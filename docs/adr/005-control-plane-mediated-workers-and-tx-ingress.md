# ADR 005: Control-Plane-Mediated HTTP Workers & `SECURITY DEFINER` Transactional App Ingress

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Two opposing forces shape how services interact with Chronograph's PostgreSQL 17 database:
1. **Worker Least-Privilege Isolation**: Allowing horizontally scaled worker processes to connect directly to PostgreSQL grants them broad database access and scatters connection pools across fleets. A compromised worker assigned to `queue-a` (or `shadow` mode) could query `queue-b`, read other tenants' payloads, or bypass queue-mode boundaries.
2. **Eliminating the Dual-Write Problem**: Conversely, business applications *already* hold a PostgreSQL transaction (`tx`) when mutating domain tables (e.g., `UPDATE orders SET status = 'PAID'`). Requiring an out-of-band HTTP/gRPC call to start or signal a workflow recreates the classic dual-write crash bug.

## Decision

Chronograph separates these two access paths intentionally:

1. **HTTP-Only Worker Fleet (`@chronograph/worker`)**:
   - Workers have **zero `@chronograph/db` dependency** and hold **zero PostgreSQL credentials**.
   - Workers exchange client credentials at `POST /v1/worker/auth/token` for short-lived (15-minute) `kid`-tagged Ed25519 JWTs (`jose`, `EdDSA`) scoped to `(tenant_id, namespace, queues[], queue_mode, worker_build_id)`, with env-injected dual-key JWKS rotation (`/.well-known/jwks.json`) and proactive background refresh at `<= 75%` TTL.
   - All `claim`, `events`, `heartbeat`, `complete`, `fail`, and `release` operations flow over persistent HTTP/1.1 keep-alive (`undici`) to the Control Plane, which enforces JWT queue/mode scope and executes queries under the `chronograph_api` (`NOBYPASSRLS`) role with `FORCE ROW LEVEL SECURITY`.
2. **Transactional App Ingress (`@chronograph/sdk/pg-tx`)**:
   - Business applications sharing the same PostgreSQL 17 database receive `EXECUTE` privilege **only** on two `chronograph_system`-owned `SECURITY DEFINER` functions (`SET search_path = pg_catalog, chronograph`): `chronograph.start_run_v1` and `chronograph.signal_run_v1`.
   - `start_run_v1` traps both idempotency-key and active-`workflow_id` unique violations inside a PL/pgSQL `EXCEPTION WHEN unique_violation` subtransaction so callers never suffer `25P02` aborted transactions.
   - `signal_run_v1` inserts into lock-free `pending_signals` and attempts a non-blocking `WORKFLOW_TURN` insert without ever locking `workflow_runs` inside the caller's business transaction (backed by the scheduler's 250ms `SignalSweeper` safety net).
   - Optional role-level tenant pinning via the admin-managed `chronograph.db_role_tenants` table (checked against `SESSION_USER` inside `start_run_v1` / `signal_run_v1`) enforces tenant boundaries for per-tenant application DB roles.

## Consequences

- **Pros**: Eliminates application dual-writes with true single-commit ACID consistency (`startWorkflowInTx` / `signalWorkflowInTx`), centralizes PostgreSQL connection pooling in the Control Plane, and guarantees zero DB credential exposure on worker fleets.
- **Cons**: Worker RPC incurs one local HTTP hop per claim/commit (measured explicitly against direct-PostgreSQL in [benchmarks.md](../benchmarks.md) B1); `start_run_v1` / `signal_run_v1` signatures require additive versioned (`_v1`, `_v2`) schema evolution.
