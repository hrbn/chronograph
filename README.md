# Chronograph

Chronograph is a self-hosted durable execution engine for TypeScript workflows backed by a single PostgreSQL 17 primary. Workflows can pause for days on timers, signals, or human WebAuthn passkey approvals, survive worker crashes without duplicate side effects, and be time-travel debugged via copy-on-write shadow forks.

- **Zero dual-write ingress:** `startWorkflowInTx` and `signalWorkflowInTx` commit workflow state in the same PostgreSQL transaction as your application data, with no outbox or CDC relay.
- **Plain TypeScript workflows:** No Webpack bundle or V8 isolate. Workflows use explicit deterministic primitives (`ctx.activity`, `ctx.sleep`, `ctx.all`, `ctx.race`, `ctx.waitForSignal`, `ctx.waitForApproval`, `ctx.now`, `ctx.randomUuid`, `ctx.patched`, `ctx.continueAsNew`) checked statically by `@hrbn/chronograph-eslint-plugin` and verified at replay time.
- **Time-travel fork & diff:** Scrub to any step in the console, override outputs, mock side-effecting activities, inject synthetic signals, and fork onto an isolated `shadow` worker queue using `O(1)` copy-on-write segments without touching production state.
- **WebAuthn passkey approval gates:** `ctx.waitForApproval` binds a passkey assertion to `(nonce, approval_id, run_id, scheduled_seq, decision, payload_digest)` and records the signed receipt in the append-only event log.
- **Production-ready multi-tenant auth:** Console OIDC (with bundled Dex for local self-hosting or any external OIDC IdP), static tenant-scoped API keys, RFC 6749 OAuth2 `client_credentials`, Ed25519 worker JWTs, least-privilege PostgreSQL column grants, and `FORCE ROW LEVEL SECURITY`.

## Architecture

```text
                       ┌────────────────────────────────────────────────┐
                       │  @hrbn/chronograph-web (Vite + React 19 SPA)   │
                       │  Generic Launcher · Scrubber · Fork/Diff · SSO │
                       └───────────────────────┬────────────────────────┘
                                               │ Same-Origin HTTP + SSE
                                               ▼
┌─────────────────────┐  Ed25519 JWT   ┌────────────────────────────────┐      OTLP
│ Worker Fleet        │◄──────────────►│ Control Plane (Fastify)        │────────────► Jaeger (:16686)
│ · live workers      │  HTTP RPC only │ · Worker RPC & Fencing         │
│ · shadow workers    │ (zero DB creds)│ · OIDC + WebAuthn + RBAC       │      Pub/Sub + Rate Limit
└─────────────────────┘                │ · API Keys + OAuth2 + /admin/* │◄───────────► Redis 7 (Valkey)
                                       └──────────────┬─────────────────┘   (non-authoritative, safe fallback)
┌─────────────────────┐  API Key / OAuth2             │
│ Backend Services    │───────────────────────────────┘
│ (ChronographClient) │  or startWorkflowInTx (PG)    │ Pool (chronograph_api + FORCE RLS)
└─────────────────────┘                               ▼
         ┌────────────────────────────┐   ┌──────────────────────────────────────────┐
         │ HA Scheduler & Reaper      │──►│ PostgreSQL 17 (Authoritative Store)      │
         │ · Timer wheel sweeper      │   │ · workflow_runs · workflow_events        │
         │ · Stale lease reaper       │   │ · task_queue (SKIP LOCKED + fence_token) │
         │ · Signal timeout sweeper   │   │ · run_fork_segments · approval_requests  │
         └────────────────────────────┘   │ · FORCE ROW LEVEL SECURITY per tenant    │
                                          └──────────────────────────────────────────┘
```

Workers never connect to PostgreSQL. Every lease, event fetch, heartbeat, completion, failure, and release flows through the control plane over HTTP authenticated with short-lived Ed25519 JWTs scoped to `(tenant_id, namespace, queues[], queue_mode, worker_build_id)`.

## Self-Hosting Quickstart (Docker Compose)

The standalone Compose stack runs PostgreSQL 17, Redis 7, a bundled [Dex](https://dexidp.io/) OIDC provider, an idempotent `bootstrap` container, the Control Plane + Web Console (`CHRONOGRAPH_AUTH_MODE=oidc`, `ENABLE_DEMO_MODE=false`), and the HA Scheduler.

### 1. Boot the stack

```bash
cp infra/.env.example infra/.env
docker compose -f infra/docker-compose.yml up -d --build
```

Add `--profile observability` with `OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4317` to also start Jaeger on `http://localhost:16686` and export Control Plane & Scheduler traces:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4317 \
  docker compose -f infra/docker-compose.yml --profile observability up -d --build
```

On first boot, the one-shot `bootstrap` container generates a persistent Ed25519 JWT signing key and session secret into the `chronograph_secrets` volume (`0600`, never rotated on restart), applies migrations `001`–`008`, configures `chronograph_api` and `chronograph_system` database roles, creates the `default` tenant, and provisions the initial Dex admin user.

### 2. Sign in to the Console

1. Wait until `curl -fsS http://localhost:8080/readyz` returns `200`.
2. Open **http://localhost:8080** and click **Sign in with Dex SSO**.
3. Sign in with the default local Dex account:
   - Email: `admin@chronograph.local`
   - Password: `password`

### 3. Provision worker & backend API credentials

You can provision credentials either via the `/v1/admin/*` HTTP API (as any `tenant_admin`) or with the bundled `chronograph-admin` CLI inside the container:

```bash
# Find your tenant ID
TENANT_ID=$(docker compose -f infra/docker-compose.yml run --rm bootstrap \
  node dist/cli/admin.js tenant create --slug default --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.tenant.id)')

# Create a live worker client for queue "orders"
docker compose -f infra/docker-compose.yml run --rm bootstrap \
  node dist/cli/admin.js worker-client create --tenant-id "$TENANT_ID" --queues orders,default --mode live

# Create a backend OAuth2 client (or static API key) for ChronographClient
docker compose -f infra/docker-compose.yml run --rm bootstrap \
  node dist/cli/admin.js oauth-client create --tenant-id "$TENANT_ID" --name orders-api --roles operator,viewer

docker compose -f infra/docker-compose.yml run --rm bootstrap \
  node dist/cli/admin.js api-key create --tenant-id "$TENANT_ID" --name ci-runner --roles operator
```

See [docs/self-hosting.md](./docs/self-hosting.md) for replacing Dex with Okta/Auth0/Keycloak/Cognito, `*_FILE` secret injection, Ed25519 key rotation, managed AWS RDS PostgreSQL 17 setup, TLS/WebAuthn reverse proxies, and AWS OpenTofu deployment.

## Installing Packages from GitHub Packages

The 5 library packages are published to GitHub Packages under `@hrbn/chronograph-*` from [github.com/hrbn/chronograph](https://github.com/hrbn/chronograph):

- `@hrbn/chronograph-sdk` — `defineWorkflow`, `defineActivity`, `ChronographClient`, and `@hrbn/chronograph-sdk/pg-tx`
- `@hrbn/chronograph-worker` — `ChronographWorker` HTTP runtime
- `@hrbn/chronograph-protocol` — wire schemas, SuperJSON codec, error classes, and `/telemetry`
- `@hrbn/chronograph-core` — deterministic replay engine and diff utilities
- `@hrbn/chronograph-eslint-plugin` — `chronograph/no-nondeterministic-workflow-api` ESLint rule

Add the `@hrbn` registry mapping to your project's `.npmrc`:

```ini
@hrbn:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Then install the packages your service needs:

```bash
pnpm add @hrbn/chronograph-sdk @hrbn/chronograph-worker zod
pnpm add -D @hrbn/chronograph-eslint-plugin
```

## Writing Workflows, Running Workers & Starting Runs

### 1. Define a deterministic workflow (`*.workflow.ts`)

```ts
import { defineActivity, defineWorkflow } from "@hrbn/chronograph-sdk";
import { z } from "zod";

export const reserveInventory = defineActivity({
  name: "reserve-inventory",
  input: z.object({ orderId: z.string(), sku: z.string() }),
  output: z.object({ reservationId: z.string() }),
  async run(_ctx, input) {
    return { reservationId: `res_${input.orderId}` };
  },
});

export const chargeCustomer = defineActivity({
  name: "charge-customer",
  input: z.object({ orderId: z.string(), amountCents: z.number() }),
  output: z.object({ chargeId: z.string() }),
  async run(ctx, input) {
    // Use ctx.idempotencyKey when calling external payment APIs
    return { chargeId: `chg_${ctx.idempotencyKey}` };
  },
});

export const orderFulfillmentWorkflow = defineWorkflow({
  name: "order-fulfillment",
  queue: "orders",
  input: z.object({ orderId: z.string(), sku: z.string(), amountCents: z.number() }),
  async run(ctx, input) {
    const startedAt = await ctx.now();
    const reservation = await ctx.activity(reserveInventory, {
      orderId: input.orderId,
      sku: input.sku,
    });

    if (input.amountCents >= 100_000) {
      const approval = await ctx.waitForApproval("high-value-order", {
        requiredRole: "finance_approver",
        requirePasskey: true,
        timeout: "24h",
        payload: { orderId: input.orderId, amountCents: input.amountCents },
      });
      if (approval.decision !== "APPROVED") {
        return { status: "REJECTED" as const };
      }
    }

    const charge = await ctx.activity(chargeCustomer, {
      orderId: input.orderId,
      amountCents: input.amountCents,
    });
    return {
      status: "FULFILLED" as const,
      reservationId: reservation.reservationId,
      chargeId: charge.chargeId,
      startedAt: startedAt.toISOString(),
    };
  },
});
```

### 2. Run a custom worker

```ts
import os from "node:os";
import {
  ChronographWorker,
  createClientCredentialsAuthProvider,
  HttpWorkerTransport,
} from "@hrbn/chronograph-worker";
import { chargeCustomer, orderFulfillmentWorkflow, reserveInventory } from "./order.workflow.js";

const controlPlaneUrl = process.env.CHRONOGRAPH_CONTROL_PLANE_URL!;
const workerBuildId = process.env.CHRONOGRAPH_WORKER_BUILD_ID ?? "v1";

const authProvider = createClientCredentialsAuthProvider({
  baseUrl: controlPlaneUrl,
  clientId: process.env.CHRONOGRAPH_WORKER_CLIENT_ID!,
  clientSecret: process.env.CHRONOGRAPH_WORKER_CLIENT_SECRET!,
  workerBuildId,
});

const transport = new HttpWorkerTransport({
  baseUrl: controlPlaneUrl,
  getHeaders: () => authProvider.getHeaders(),
  onClose: () => authProvider.stop(),
});

const worker = new ChronographWorker({
  transport,
  workerId: `orders-worker-${os.hostname()}`,
  workerBuildId,
  queueName: "orders",
  queueMode: "live",
  workflows: [orderFulfillmentWorkflow],
  activities: [reserveInventory, chargeCustomer],
});

worker.start();
```

To package a custom worker inside this monorepo with Docker, pass `WORKER_DIR` and `WORKER_PACKAGE` to `infra/docker/Dockerfile.worker`:

```bash
docker build -f infra/docker/Dockerfile.worker \
  --build-arg WORKER_DIR=apps/my-worker \
  --build-arg WORKER_PACKAGE=@myorg/my-worker \
  -t my-chronograph-worker:v1 .
```

### 3. Start workflows from backend services

**Over HTTP using OAuth2 `client_credentials` or an API key (`ChronographClient`):**

```ts
import { ChronographClient } from "@hrbn/chronograph-sdk";

// Option A: OAuth2 client_credentials (short-lived Ed25519 JWTs with proactive refresh)
const client = new ChronographClient({
  baseUrl: "http://localhost:8080",
  oauth2: {
    clientId: process.env.CHRONOGRAPH_OAUTH_CLIENT_ID!,
    clientSecret: process.env.CHRONOGRAPH_OAUTH_CLIENT_SECRET!,
  },
});

// Option B: Static tenant-scoped API key
// const client = new ChronographClient({
//   baseUrl: "http://localhost:8080",
//   apiKey: process.env.CHRONOGRAPH_API_KEY!,
// });

const { runId } = await client.start(
  orderFulfillmentWorkflow,
  { orderId: "1001", sku: "SKU-42", amountCents: 25_000 },
  {
    workflowId: "order-1001",
    queueName: "orders",
    idempotencyKey: "order:1001",
  },
);
```

**Or atomically inside your PostgreSQL transaction (`startWorkflowInTx`):**

```ts
import { fromPg, startWorkflowInTx } from "@hrbn/chronograph-sdk/pg-tx";

await pgClient.query("BEGIN");
await pgClient.query("INSERT INTO orders (id, status) VALUES ($1, 'PENDING')", [orderId]);
await startWorkflowInTx(
  orderFulfillmentWorkflow,
  { orderId, sku: "SKU-42", amountCents: 25_000 },
  {
    tx: fromPg(pgClient),
    tenantId,
    workflowId: `order-${orderId}`,
    idempotencyKey: `order:${orderId}`,
  },
);
await pgClient.query("COMMIT");
```

(Ensure your application's PostgreSQL role is pinned to `tenantId` via `chronograph-admin db-role pin --role <pg-role> --tenant-id <uuid>` — see [docs/self-hosting.md](./docs/self-hosting.md).)

## Optional Local AWS Interactive Demo (Floci)

If you want to explore Chronograph's Passkey approval gate, Fork-from-Step-N shadow debugging, and live ECS `StopTask` failover locally without writing a worker first, an optional interactive demo runs against [Floci](https://github.com/hectorvent/floci) (local AWS VPC, RDS PG17, ElastiCache Valkey, Cognito, and ECS). All demo flags (`enable_demo_mode = true`, `enable_demo_chaos = true`) are isolated strictly in [infra/floci.auto.tfvars](./infra/floci.auto.tfvars).

```bash
pnpm install
pnpm build
./infra/scripts/bootstrap-floci.sh
```

Once `http://localhost:8080/readyz` is ready:

1. Open **http://localhost:8080** and sign in with the seeded Floci demo user (`admin@demo.local` / `DemoPassword123!`; additional accounts: `approver@demo.local`, `operator@demo.local`, `viewer@demo.local`).
2. **Passkey payout:** In Chrome DevTools (`More tools → WebAuthn`), enable a virtual `ctap2` internal authenticator, enroll a passkey in **Approval Inbox**, launch the **Passkey Payout** preset from **Run Explorer**, approve it with your virtual passkey, and inspect the signed WebAuthn receipt on `APPROVAL_RESOLVED`.
3. **Fork-from-Step-N:** Launch the **Step-4 Failure** preset (malformed IBAN), select `fetch-invoice` (`ACTIVITY_COMPLETED`), click **Fork from Step**, fix the IBAN, and click **Compare vs Parent** to inspect the shadow diff while production history stays unchanged.
4. **ECS worker kill & traces:** Open the **Workers** tab to stop a live worker task and watch failover complete with zero duplicate side effects, then view correlated OTel spans at **http://localhost:16686**.

Teardown:

```bash
docker rm -f chronograph-floci chronograph-pg-proxy $(docker ps -aq --filter name=floci-aws-) 2>/dev/null || true
```

## Benchmarks

Benchmarks ran on an Apple M5 Max (18 cores, 48 GB RAM, macOS arm64) against Floci RDS PostgreSQL 17.12 (`synchronous_commit = on`, `shared_buffers = 128MB`, `max_wal_size = 1GB`). See [docs/benchmarks.md](./docs/benchmarks.md) for full tables and reproduction instructions.

| Suite | Workload | Result |
| --- | --- | --- |
| B1, direct PostgreSQL | 5-step workflow, 1 to 32 workers | 308 to 1,182.6 transitions/s (25.7 to 98.7 workflows/s). Schedule p99 rises from 23 to 423 ms and commit p99 from 3.64 to 54.55 ms. |
| B1, control-plane HTTP | 5-step workflow over Ed25519 RPC, 1 to 32 workers | Peaks at 837 transitions/s (69.8 workflows/s) with 4 workers, with schedule p99 of 8 ms and commit p99 of 8.06 ms. Saturates by 32 workers at 548 transitions/s. |
| B2, queue bloat soak | 120 s smoke soak paced at 300 transitions/s | 36,055 transitions (299.7 to 300.8/s). Dead tuples peak at 11,985, WAL runs at 1.15 to 2.3 MB/s, and p99 moves from 13.27 to 14.68 ms. |
| B3, replay depth | 10 to 5,000 steps (`db_fetch`, `http_fetch`, `js_replay`) | Total replay p95 is 3.88 ms at 100 steps, 26.82 ms at 1,000 steps, and 171.95 ms at 5,000 steps. HTTP fetch p95 at those depths is 2.89, 13.38, and 55.05 ms. |
| B4, timer burst | 10,000 timers due at once, 2 sweepers | Drained in 6.19 s (1,616.6 timers/s) against an SLO of 15 s. |
| B5, live ECS chaos | 100 workflows, 2 ECS `StopTask` kills | All 100 completed in 18.34 s with 0 duplicates and 0 dead-lettered tasks. |

## Repository Structure

| Path | Contents |
| --- | --- |
| `packages/protocol` | `@hrbn/chronograph-protocol` — browser-safe Zod wire schemas, pure-JS SHA-256 + SuperJSON codec, error classes, and `/telemetry` (OTel & Prometheus) |
| `packages/core` | `@hrbn/chronograph-core` — deterministic workflow replayer, command context, run diffing, and `fast-check` property tests |
| `packages/sdk` | `@hrbn/chronograph-sdk` — `defineWorkflow`, `defineActivity`, `ChronographClient` (API key + OAuth2), and `/pg-tx` transactional ingress |
| `packages/worker` | `@hrbn/chronograph-worker` — HTTP-only worker runtime, Ed25519 token refresh, long-poll prefetch, graceful drain, and fail-closed shadow mode |
| `packages/eslint-plugin` | `@hrbn/chronograph-eslint-plugin` — `chronograph/no-nondeterministic-workflow-api` AST rule for `**/*.workflow.ts` |
| `packages/db` | Internal PostgreSQL 17 migrations (`001`–`008`), managed-RDS-compatible `FORCE RLS`, column-restricted grants, scrypt credential hashing, and admin/workflow repositories |
| `apps/control-plane` | Fastify API, worker RPC, OAuth2 `/v1/oauth/token`, `/v1/admin/*`, `chronograph-admin` CLI, HA scheduler & reaper, SSE, OIDC, WebAuthn, and SPA static hosting |
| `apps/web` | Time-Travel Debugger (Vite, React 19, TanStack Query/Router), generic `StartWorkflowPanel`, fork/diff viewer, and passkey approval inbox |
| `apps/demo-worker` | Optional `vendor-payout` reference workflow for the Floci walkthrough |
| `apps/bench` | B1–B5 benchmark harness and report generator |
| `infra/` | Standalone Docker Compose + Dex OIDC (`docker-compose.yml`), production-parameterized OpenTofu AWS modules, Dockerfiles, and Floci bootstrap scripts |
| `tests/` | Chaos tests (`SIGKILL` failover), security isolation & WebAuthn tests, SDK/PG-tx tests, and Playwright Floci E2E walkthrough |

## Documentation & ADRs

- [Self-Hosting & Production Operations Guide](./docs/self-hosting.md)
- [TypeScript API Reference](./docs/api/README.md) (generated by TypeDoc; `pnpm docs:generate` / `pnpm docs:check`)
- [ADR 001: Explicit durable primitives over V8 isolate sandboxes](./docs/adr/001-explicit-steps-over-v8-isolates.md)
- [ADR 002: PostgreSQL `SKIP LOCKED` and monotonic fencing over a message broker](./docs/adr/002-skip-locked-and-fencing-over-broker.md)
- [ADR 003: Disjoint copy-on-write segments for fork history](./docs/adr/003-disjoint-cow-fork-segments.md)
- [ADR 004: WebAuthn step-up challenges bound to the approval decision](./docs/adr/004-webauthn-challenge-binding.md)
- [ADR 005: Control-plane HTTP workers and `SECURITY DEFINER` transactional ingress](./docs/adr/005-control-plane-mediated-workers-and-tx-ingress.md)

## Development & Tests

```bash
# Build, typecheck, lint, TypeDoc check, and unit/property tests (no Docker required)
pnpm build
pnpm typecheck
pnpm lint
pnpm docs:check
pnpm test

# Verify all 5 @hrbn/chronograph-* tarballs install & compile in an isolated external project
pnpm test:pack

# PostgreSQL 17 + Redis 7 integration & negative security suites (uses Testcontainers)
pnpm test:integration

# Multi-container SIGKILL chaos failover test (100 concurrent workflows)
pnpm test:chaos

# End-to-end Playwright walkthrough against live Floci stack
pnpm test:e2e
```
