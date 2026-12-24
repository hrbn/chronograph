# ADR 005: Control-plane HTTP workers and `SECURITY DEFINER` transactional ingress

Status: Accepted
Date: 2026-12-22

## Context

Workers and business applications need different kinds of access to Chronograph's PostgreSQL 17 database.

Workers scale horizontally. If each worker connected to PostgreSQL directly, connection pools would spread across the fleet and every worker would hold more database privilege than it needs. A compromised worker assigned to `queue-a` (or to `shadow` mode) could query `queue-b`, read other tenants' payloads, or cross queue-mode boundaries.

Business applications already hold a PostgreSQL transaction (`tx`) when they update domain tables, for example with `UPDATE orders SET status = 'PAID'`. If they start or signal a workflow through a separate HTTP or gRPC call, the dual-write problem from ADR 002 comes back.

## Decision

1. Workers (`@hrbn/chronograph-worker`) reach Chronograph only over HTTP. The package doesn't depend on `@hrbn/chronograph-db`, and workers hold no PostgreSQL credentials.
2. A worker exchanges client credentials at `POST /v1/worker/auth/token` for an Ed25519 JWT (`jose`, `EdDSA`). The token carries a `kid`, expires after 15 minutes, and is scoped to `(tenant_id, namespace, queues[], queue_mode, worker_build_id)`. Signing keys rotate through a JWKS that holds 2 keys loaded from environment variables or `*_FILE` secret paths (`/.well-known/jwks.json`). Workers refresh the token in the background before 75% of its TTL has passed.
3. Workers send all `claim`, `events`, `heartbeat`, `complete`, `fail`, and `release` calls to the control plane over persistent HTTP/1.1 keep-alive connections (`undici`). The control plane enforces the queue and mode scope in the JWT. It runs queries as the `chronograph_api` role, which has `NOBYPASSRLS`, with `FORCE ROW LEVEL SECURITY` on the tables.
4. Business applications that use the same PostgreSQL 17 database get `EXECUTE` on only 2 functions, `chronograph.start_run_v1` and `chronograph.signal_run_v1`. Both are `SECURITY DEFINER` functions owned by `chronograph_system` with `SET search_path = pg_catalog, chronograph`. `@hrbn/chronograph-sdk/pg-tx` exposes them to applications.
5. `start_run_v1` catches unique violations on idempotency keys and on active `workflow_id` values in a PL/pgSQL `EXCEPTION WHEN unique_violation` subtransaction. The caller's transaction never aborts with `25P02`.
6. `signal_run_v1` inserts into the lock-free `pending_signals` table and tries a `WORKFLOW_TURN` insert that doesn't block. It doesn't lock `workflow_runs` inside the caller's transaction. If the turn isn't inserted right away, the scheduler's `SignalSweeper` picks up the pending signal within 250ms.
7. Applications that use a database role per tenant can map roles to tenants in `chronograph.db_role_tenants`, which admins manage. `start_run_v1` and `signal_run_v1` check `SESSION_USER` against that table.

## Consequences

Business applications start and signal workflows (`startWorkflowInTx` and `signalWorkflowInTx`) in the same ACID commit as their domain writes. All PostgreSQL connection pooling is in the control plane.

Each worker claim and commit adds one local HTTP hop. [benchmarks.md](../benchmarks.md) B1 measures that cost against direct PostgreSQL access. Any change to `start_run_v1` or `signal_run_v1` needs a new versioned function (`_v1`, `_v2`).
