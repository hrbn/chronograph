# Self-Hosting & Production Operations Guide

This guide covers deploying Chronograph in production with PostgreSQL 17 (including managed AWS RDS), Redis 7, an external OIDC identity provider, TLS/WebAuthn, and custom workers.

## 1. PostgreSQL 17 Role Separation & Managed RDS Compatibility

Chronograph enforces tenant isolation in PostgreSQL using `FORCE ROW LEVEL SECURITY` across all 15 tenant tables and three distinct database roles:

| Role / Env Var | Purpose | Privileges |
| --- | --- | --- |
| `DATABASE_URL_ADMIN` (master / DBA role) | Day-0 migrations (`migrate`), password setup (`setup-roles`), and `db-role pin` | Table owner (`chronograph_migrator` member) and `CREATEROLE`; never given to runtime services |
| `DATABASE_URL_SYSTEM` (`chronograph_system`) | HA Scheduler (`dist/scheduler.js`) and CLI tenant/user/credential administration | Granted `system_access_*` RLS policies (`USING (true) WITH CHECK (true)`); `SELECT`-only on `db_role_tenants`; never given to the Control Plane |
| `DATABASE_URL_API` (`chronograph_api`) | Control Plane HTTP API (`dist/index.js`) | Subject to `FORCE RLS` (`tenant_isolation_*` scoped strictly `TO chronograph_api`); column-restricted grants on `api_keys`, `oauth_clients`, and `worker_clients` **excluding `secret_hash`** |

### Managed AWS RDS PostgreSQL 17 (`NOBYPASSRLS`)

Migrations `001`–`008` work out of the box with a non-superuser RDS master role (`CREATEROLE CREATEDB NOBYPASSRLS`):

- `001_roles_and_schema.sql` guards `BYPASSRLS` when the migrating role lacks `rolsuper`/`rolbypassrls`, creates `chronograph_api` and `chronograph_system` with `NOLOGIN` and no default password, and grants `chronograph_migrator` to `CURRENT_USER` before transferring schema ownership.
- `008_service_auth.sql` scopes every `tenant_isolation_*` policy explicitly `TO chronograph_api` and adds `system_access_* TO chronograph_system` policies so `chronograph_system` works identically without `BYPASSRLS` and separate application roles using `startWorkflowInTx` never fail on non-UUID `app.tenant_id` GUCs.

### Pinning Application Roles for `startWorkflowInTx`

When your application backend calls `startWorkflowInTx` / `signalWorkflowInTx` directly inside its PostgreSQL transactions, pin its database login role to a tenant ID using `DATABASE_URL_ADMIN`:

```bash
DATABASE_URL_ADMIN="postgres://rds_admin:...@db:5432/chronograph" \
  chronograph-admin db-role pin --role orders_app_role --tenant-id <tenant-uuid>
```

## 2. Day-0 Bootstrap with `chronograph-admin`

The `chronograph-admin` CLI is bundled in the Control Plane image (`node dist/cli/admin.js`) and enforces strict database-URL partitioning:

| Command | Required Env Var | Purpose |
| --- | --- | --- |
| `keygen [--json]` | None (offline) | Generate an Ed25519 PKCS8 private key, SPKI public key, and 64-hex session secret |
| `migrate [--json]` | `DATABASE_URL_ADMIN` | Apply pending SQL migrations (`001`–`008`) |
| `setup-roles --api-password <pw> --system-password <pw>` | `DATABASE_URL_ADMIN` | Atomically enable `LOGIN` and set passwords for `chronograph_api` and `chronograph_system` |
| `db-role pin --role <pg-role> --tenant-id <uuid>` | `DATABASE_URL_ADMIN` | Pin an application DB role in `chronograph.db_role_tenants` |
| `db-role unpin --role <pg-role>` | `DATABASE_URL_ADMIN` | Remove a DB role pin |
| `tenant create --slug <slug> [--id <uuid>] [--webhook-secret <sec>]` | `DATABASE_URL_SYSTEM` or `DATABASE_URL_ADMIN` | Idempotently create a tenant (preserves existing webhook secret without re-disclosing on repeat runs) |
| `tenant rotate-webhook-secret --tenant-id <uuid>` | `DATABASE_URL_SYSTEM` or `DATABASE_URL_ADMIN` | Rotate a tenant's HMAC webhook secret |
| `user upsert --tenant-id <uuid> --oidc-sub <sub> --email <email> --roles <r1,r2>` | `DATABASE_URL_SYSTEM` or `DATABASE_URL_ADMIN` | Idempotently upsert a user and RBAC memberships (`viewer`, `operator`, `finance_approver`, `tenant_admin`) |
| `user list --tenant-id <uuid>` | `DATABASE_URL_SYSTEM` or `DATABASE_URL_ADMIN` | List users and roles for a tenant |
| `worker-client create\|list\|revoke` | `DATABASE_URL_SYSTEM` or `DATABASE_URL_ADMIN` | Mint (`wrk_<16-hex>`), inspect, or soft-revoke worker credentials |
| `oauth-client create\|list\|revoke` | `DATABASE_URL_SYSTEM` or `DATABASE_URL_ADMIN` | Mint (`oac_<16-hex>`), inspect, or soft-revoke OAuth2 `client_credentials` clients |
| `api-key create\|list\|revoke` | `DATABASE_URL_SYSTEM` or `DATABASE_URL_ADMIN` | Mint (`chg_live_<prefix>_<secret>`), inspect, or soft-revoke static API keys |

All commands accept `--json` for structured output (including `{ "error": "..." }` on `stderr` when failing). Generated secrets are printed once at creation time.

## 3. Day-2 Admin API & Machine-to-Machine Authentication

Users with the `tenant_admin` role can manage their own tenant's credentials and RBAC memberships over HTTP (strictly scoped by `FORCE RLS` under `chronograph_api`):

- `GET / POST /v1/admin/api-keys`, `DELETE /v1/admin/api-keys/:id`
- `GET / POST /v1/admin/oauth-clients`, `DELETE /v1/admin/oauth-clients/:clientId`
- `GET / POST /v1/admin/worker-clients`, `DELETE /v1/admin/worker-clients/:clientId`
- `GET / POST /v1/admin/users` (maps cross-tenant `oidc_sub` collisions to `409 Conflict`)

### API Keys vs. OAuth2 `client_credentials`

- **OAuth2 `client_credentials` (`POST /v1/oauth/token`):** Recommended for backend services. Exchanges `application/x-www-form-urlencoded` `grant_type=client_credentials&client_id=...&client_secret=...` for a short-lived Ed25519 JWT (`aud: "chronograph-api"`, default TTL `OAUTH_TOKEN_TTL_SECONDS=900`). `ChronographClient` handles singleflight caching, proactive refresh, and bounded retry backoff automatically.
- **Static API Keys:** Pass `Authorization: Bearer chg_live_<prefix>_<secret>` directly (useful for CI jobs and scripts). Revocation takes effect immediately; optional ISO-8601 `expiresAt` timestamps are enforced on every request.
- **Human-only approval guardrail:** Both `api_key` and `oauth2` principals can read `GET /v1/approvals*`, but receive `403` on all WebAuthn enrollment and approval mutation routes (`/v1/approvals/:id/decide`, `/v1/approvals/:id/challenge`, `/v1/auth/webauthn/*`).

## 4. Secrets, `*_FILE` Loading & Fail-Closed Configuration

When `CHRONOGRAPH_AUTH_MODE=oidc`:

- `CHRONOGRAPH_SESSION_SECRET` (or `CHRONOGRAPH_SESSION_SECRET_FILE`) **must** be explicitly set to a non-default secret (>= 16 chars; 64 hex chars recommended from `chronograph-admin keygen`). The Control Plane refuses to boot if omitted or left at the dev default.
- `CHRONOGRAPH_JWT_ACTIVE_KEY` (or `CHRONOGRAPH_JWT_ACTIVE_KEY_FILE`) **must** be set to a PKCS8 Ed25519 private key PEM; otherwise `/readyz` fails closed with `503` (ephemeral keys are never minted in `oidc` mode).
- Direct environment variables take precedence over `*_FILE`. When the direct variable is unset and a `*_FILE` path is configured, startup fails fast if the file is missing, unreadable, or empty after trimming whitespace.
- Database connection settings can be passed either as full `DATABASE_URL_API` / `DATABASE_URL_SYSTEM` / `DATABASE_URL_ADMIN` URLs or as separate `DB_HOST`, `DB_PORT` (default `5432`), `DB_NAME`, and `DB_{API,SYSTEM,ADMIN}_{USER,PASSWORD}` variables (which percent-encode credentials containing URI delimiters such as `/`, `?`, or `#`).
- `infra/docker/Dockerfile.control-plane` pre-creates `/var/lib/chronograph/secrets` owned by `node:node` (`0700`) so non-root containers can mount read-only secret volumes or Kubernetes/Docker secrets cleanly.

## 5. Replacing Bundled Dex with an External OIDC IdP

The standalone `infra/docker-compose.yml` bundles Dex so local self-hosting works with zero external setup. For production, remove the `dex` service and configure your IdP (Okta, Auth0, Keycloak, Microsoft Entra ID, Google Workspace, or AWS Cognito):

| Env Var | Description |
| --- | --- |
| `CHRONOGRAPH_AUTH_MODE` | Set to `oidc` |
| `OIDC_ISSUER_EXTERNAL` | Exact `iss` claim emitted in your IdP's `id_token` |
| `OIDC_AUTHORIZE_URL` | Browser-reachable OAuth2 authorization endpoint (defaults to `${OIDC_ISSUER_EXTERNAL}/oauth2/authorize`) |
| `OIDC_JWKS_INTERNAL_URL` | Control-plane-reachable JWKS endpoint used to verify `id_token` signatures |
| `OIDC_TOKEN_INTERNAL_URL` | Control-plane-reachable OAuth2 token endpoint for authorization-code exchange |
| `OIDC_CLIENT_ID` | OIDC client ID registered in your IdP |
| `OIDC_CLIENT_SECRET` | Optional confidential client secret (sent via `client_secret_post` during code exchange; omit for public PKCE-only clients) |
| `OIDC_PROVIDER_NAME` | Button label shown on the login screen (default: `SSO`, rendering `Sign in with SSO`) |
| `OIDC_REDIRECT_URI` | Must match `${WEBAUTHN_ORIGIN}/v1/auth/callback` and your IdP's allowed callback URL |
| `ENABLE_DEMO_MODE` | Keep `false` (default) in production |
| `ENABLE_DEMO_CHAOS` | Keep `false` (default) in production |

Register each user's exact IdP `sub` claim in Chronograph via `chronograph-admin user upsert` or `POST /v1/admin/users`. Users who authenticate with your IdP but are not provisioned in Chronograph receive `403`.

## 6. Zero-Downtime Ed25519 Key Rotation

Control Plane signs both worker JWTs (`aud: "chronograph-worker-rpc"`) and OAuth2 API JWTs (`aud: "chronograph-api"`) with Ed25519 and publishes active + previous public keys at `GET /.well-known/jwks.json`.

To rotate the signing key with zero downtime:

1. Generate a new keypair with `chronograph-admin keygen --json`.
2. Set `CHRONOGRAPH_JWT_PREVIOUS_PUBLIC_KEY` to the current active public key and `CHRONOGRAPH_JWT_PREVIOUS_KID` to the current `CHRONOGRAPH_JWT_ACTIVE_KID`.
3. Update `CHRONOGRAPH_JWT_ACTIVE_KEY` to the new private key and bump `CHRONOGRAPH_JWT_ACTIVE_KID` (for example `ed25519-active-2`).
4. Roll out the Control Plane replicas. In-flight worker and OAuth2 tokens signed by the previous key remain valid until expiry.
5. After the maximum token TTL (`max(15m, OAUTH_TOKEN_TTL_SECONDS)`), remove `CHRONOGRAPH_JWT_PREVIOUS_PUBLIC_KEY`.

## 7. TLS, Reverse Proxy & WebAuthn Passkeys

- Terminate TLS at your reverse proxy / load balancer and set:
  - `WEBAUTHN_ORIGIN=https://chronograph.example.com`
  - `WEBAUTHN_RP_ID=chronograph.example.com`
  - `OIDC_REDIRECT_URI=https://chronograph.example.com/v1/auth/callback`
- When `WEBAUTHN_ORIGIN` starts with `https://`, Chronograph automatically sets the `Secure` attribute on both `chronograph_session` and `chronograph_oidc_pkce` cookies (`HttpOnly`, `SameSite=Lax`).
- Disable proxy response buffering for Server-Sent Events (`/v1/runs/stream` and `/v1/runs/:id/stream`) — for example `proxy_buffering off;` in Nginx.
- All mutating browser requests require same-origin `Origin` / `Sec-Fetch-Site` headers matching `WEBAUTHN_ORIGIN`.

## 8. Deploying to AWS with OpenTofu (`infra/`)

The OpenTofu root module in `infra/` defaults to production-safe settings (`use_floci = false`, `enable_demo_mode = false`, `enable_demo_chaos = false`, no static AWS credentials, and no localhost URLs). Do **not** commit or apply `infra/floci.auto.tfvars` in real AWS environments — pass a dedicated `.tfvars` file (or remove `floci.auto.tfvars` in your deployment pipeline) supplying:

- `public_origin`, `webauthn_rp_id`, `control_plane_internal_url`, `jaeger_ui_url`, `jaeger_otlp_internal_endpoint`
- `db_master_password`, `db_api_password`, `db_system_password`, `jwt_active_key_pem`, `session_secret`
- `worker_queue_name`, `worker_build_id`, `worker_live_client_id`/`secret`, `worker_shadow_client_id`/`secret`
- `cognito_domain_prefix` (to provision Cognito Hosted UI OAuth2 authorize/token endpoints) OR explicit `oidc_issuer_external`, `oidc_jwks_internal_url`, `oidc_authorize_url`, `oidc_token_internal_url`, and `oidc_client_id` for an external IdP

When `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` are unset, the Control Plane defers to the default AWS SDK IAM task-role credential chain.

## 9. Scaling, Redis Degradation & Observability

- **Control Plane:** Stateless; scale horizontally behind a load balancer. Ensure all replicas share the same `CHRONOGRAPH_JWT_ACTIVE_KEY` and `CHRONOGRAPH_SESSION_SECRET`.
- **HA Scheduler (`dist/scheduler.js`):** Run 2+ replicas; timer sweeping, stale-lease reaping, and signal timeouts use PostgreSQL `FOR UPDATE SKIP LOCKED` and are safe under concurrent replicas.
- **Redis 7:** Strictly non-authoritative (Pub/Sub wakeups + distributed rate limiting). If Redis goes down, Chronograph degrades gracefully to PostgreSQL polling and sets `chronograph_redis_degraded` to `1` without losing events or SSE updates.
- **Health & Metrics:**
  - `GET /livez` — process liveness
  - `GET /readyz` — verifies PostgreSQL connectivity and that the Ed25519 JWT issuer is initialized
  - `GET /metrics` — Prometheus metrics (also served on `SCHEDULER_METRICS_PORT`, default `9091`, by the scheduler)
  - `OTEL_EXPORTER_OTLP_ENDPOINT` — optional OTLP gRPC endpoint for OpenTelemetry traces
