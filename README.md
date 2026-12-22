# Chronograph

**A self-hosted, PostgreSQL-native durable execution and time-travel workflow engine in TypeScript.**

Chronograph executes multi-day, crash-resilient TypeScript workflows backed by a single PostgreSQL 17 primary. Rather than rebuilding Temporal at hyperscale, Chronograph makes a deliberate architectural bet for the 90% of teams that do not need sharded History partitions:

- **ACID Transactional Triggering (`startWorkflowInTx` / `signalWorkflowInTx`)**: Start or signal a workflow inside the exact same PostgreSQL `COMMIT` as your application write—eliminating the dual-write problem and custom outbox/CDC relays.
- **Zero-Bundler Explicit Determinism**: Author workflows in standard Node/TypeScript using explicit primitives (`ctx.step`, `ctx.sleep`, `ctx.all`, `ctx.race`, `ctx.waitForApproval`, `ctx.patched`, `ctx.continueAsNew`) enforced by `@chronograph/eslint-plugin` and runtime non-determinism detection—no Webpack bundler or V8 isolate sandbox.
- **Browser-Native Time-Travel & Disjoint CoW Fork-from-Step-N**: Scrub any historical step in the web debugger, override an input or mock a side-effecting activity, fork into an isolated `shadow` worker queue via O(1) copy-on-write history segments, and inspect the live side-by-side diff without mutating the production run.
- **First-Class WebAuthn/Passkey Approval Gates**: Pause sensitive workflows (`ctx.waitForApproval`) until an RBAC-authorized approver signs a challenge cryptographically bound to `(tenant_id, run_id, approval_id, decision, payload_sha256)`, storing the verified assertion receipt inside the immutable event log.
- **Measured Scaling Ceiling**: Ships a reproducible 5-suite benchmark harness (`@chronograph/bench`) quantifying exact PostgreSQL throughput, autovacuum bloat, replay scaling, timer storm drain rate, and live ECS crash recovery.

---

## Architecture

```text
                       ┌───────────────────────────────────────────────┐
                       │  @chronograph/web (Vite + React 19 SPA)       │
                       │  Time-Travel Scrubber · Fork/Diff · Passkeys  │
                       └───────────────────────┬───────────────────────┘
                                               │ Same-Origin HTTP + SSE
                                               ▼
┌─────────────────────┐  Ed25519 JWT   ┌───────────────────────────────┐      OTLP
│ Worker Fleet        │◄──────────────►│ Control Plane (Fastify)       │────────────► Jaeger (:16686)
│ · worker-live  (x2) │  HTTP RPC only │ · Worker RPC & Fencing        │
│ · worker-shadow(x1) │  (zero DB creds)│ · OIDC + WebAuthn + RBAC      │      Pub/Sub + Rate Limit
│   fail-closed mocks │                │ · Fork/Diff + SSE Stream      │◄───────────► Redis 7 (Valkey)
└─────────────────────┘                └──────────────┬────────────────┘   (non-authoritative; safe fallback)
                                                      │
         ┌────────────────────────────┐               │ Pool (RLS app role + system role)
         │ HA Scheduler & Reaper (x2) │───────────────▼──────────────────────────────┐
         │ · Timer wheel sweeper      │   PostgreSQL 17 (Authoritative Store)        │
         │ · Stale lease reaper       │   · workflow_runs · workflow_events          │
         │ · Signal timeout sweeper   │   · task_queue (SKIP LOCKED + fencing_token) │
         └────────────────────────────┘   · run_fork_segments · approval_requests    │
                                          · FORCE ROW LEVEL SECURITY per tenant      │
                                          └──────────────────────────────────────────┘
```

Workers **never connect to PostgreSQL directly**; all task leases, heartbeats, event appends, and fencing token checks flow through the Control Plane over short-lived Ed25519 JWTs scoped to `(tenant_id, allowed_queues, execution_mode)`.

---

## Quickstart (< 5 Minutes on Local Floci AWS Stack)

Chronograph provisions its complete local infrastructure—VPC, RDS PostgreSQL 17, ElastiCache Valkey (Redis), Cognito OIDC User Pool, and ECS services (`control-plane`, `scheduler`, `worker-live`, `worker-shadow`, `jaeger`)—against [Floci](https://github.com/hectorvent/floci) using OpenTofu.

### Prerequisites

- **Docker** (Docker Desktop or OrbStack)
- **Node.js** `>= 22.0.0`
- **pnpm** `12.x` (`corepack enable`)
- **OpenTofu** (`tofu`) — optional if running via Docker (the bootstrap script automatically falls back to `ghcr.io/opentofu/opentofu:1.9`)

### 1. Install, Provision & Seed

```bash
pnpm install
./infra/scripts/bootstrap-floci.sh
```

The bootstrap script builds the Docker images, boots Floci, runs `tofu apply`, applies SQL migrations, seeds Cognito users + tenant memberships + demo runs, and waits for `http://localhost:8080/healthz`.

### 2. Open the Consoles

| Service | URL | Notes |
| --- | --- | --- |
| **Chronograph Web UI & API** | http://localhost:8080 | Same-origin SPA + SSE + API |
| **Jaeger Distributed Traces** | http://localhost:16686 | Select `chronograph-control-plane` / `chronograph-demo-worker` |
| **Prometheus Metrics** | http://localhost:8080/metrics | `chronograph_redis_degraded`, RPC latency, leases |

**Seeded Demo Accounts** (password for all accounts: `DemoPassword123!`):

| Email | Roles |
| --- | --- |
| `admin@demo.local` | `tenant_admin`, `operator`, `finance_approver`, `viewer` |
| `approver@demo.local` | `finance_approver`, `viewer` |
| `operator@demo.local` | `operator`, `viewer` |
| `viewer@demo.local` | `viewer` |

### 3. Interactive Demo Walkthrough

1. **WebAuthn/Passkey Approval (`$1,500` Vendor Payout)**:
   - Open http://localhost:8080 and sign in as `admin@demo.local` (`DemoPassword123!`).
   - Open Chrome DevTools → **More Tools → WebAuthn** → check **Enable virtual authenticator environment** → add a `ctap2` / `internal` authenticator with Resident Key & User Verification enabled.
   - Navigate to **Approvals**, click **Register Passkey**, then approve the seeded `$1,500` vendor payout.
   - Open the run in the **Time-Travel Scrubber** to inspect the `APPROVAL_GRANTED` event and its cryptographic WebAuthn receipt (`credentialId`, `signCount`, `userVerified`, `payloadSha256`).
2. **Fork-from-Step-N Time-Travel Fix (Malformed IBAN Run)**:
   - Open the failed `vendor-payout` run (failed at `disburse-funds` due to a malformed IBAN).
   - Select step 3 in the **Time-Travel Scrubber** and click **Fork from Step**.
   - Override the payload with a valid IBAN and mock `disburse-funds` with a deterministic return value.
   - Watch the `shadow` worker complete the forked run without mutating the original run, then inspect the side-by-side **Diff Viewer** (`IDENTICAL` prefix → `DIVERGED` suffix).
3. **Live Chaos Failover (ECS `StopTask`)**:
   - Open the **Kill Worker** panel on a running workflow (or trigger a fresh payout), click **Kill Worker** to invoke Floci ECS `StopTask`, and watch the surviving worker automatically take over the expired lease with zero duplicate side effects.
4. **Distributed Tracing**:
   - Open http://localhost:16686 to view correlated OpenTelemetry spans spanning the Control Plane, Worker RPC hops, and linked activity executions.

### Teardown

```bash
docker rm -f chronograph-floci chronograph-pg-proxy $(docker ps -aq --filter name=floci-aws-) 2>/dev/null || true
```

---

## Writing a Workflow

Workflows are standard TypeScript modules (`*.workflow.ts`) validated statically by `@chronograph/eslint-plugin`:

```ts
import { defineActivity, defineWorkflow } from "@chronograph/sdk";
import { z } from "zod";

export const disburseFunds = defineActivity({
  name: "disburse-funds",
  inputSchema: z.object({ payoutId: z.string(), iban: z.string(), amountCents: z.number() }),
  outputSchema: z.object({ transferId: z.string() }),
  async execute(input, ctx) {
    // Runs on worker; ctx.idempotencyKey = `${runId}:${stepId}`
    return { transferId: `tx_${ctx.idempotencyKey}` };
  },
});

export const vendorPayout = defineWorkflow({
  name: "vendor-payout",
  inputSchema: z.object({ payoutId: z.string(), iban: z.string(), amountCents: z.number() }),
  outputSchema: z.object({ status: z.string(), transferId: z.string().optional() }),
  async run(ctx, input) {
    // Parallel deterministic fan-out
    const [invoice, sanctions] = await ctx.all([
      ctx.step("fetch-invoice", fetchInvoice, { payoutId: input.payoutId }),
      ctx.step("verify-sanctions", verifySanctions, { iban: input.iban }),
    ]);

    if (!sanctions.cleared) return { status: "REJECTED_SANCTIONS" };

    // First-class WebAuthn Passkey approval gate for payouts >= $1,000
    if (input.amountCents >= 100_000) {
      const approval = await ctx.waitForApproval("finance-signoff", {
        requiredRole: "finance_approver",
        requirePasskey: true,
        timeoutMs: 24 * 60 * 60 * 1000,
        summary: { payoutId: input.payoutId, amountCents: input.amountCents, vendor: invoice.vendor },
      });
      if (approval.decision !== "APPROVED") return { status: "REJECTED_APPROVAL" };
    }

    // Safe rolling deploys for in-flight runs
    if (ctx.patched("v2-iban-checksum")) {
      await ctx.step("validate-iban", validateIban, { iban: input.iban });
    }

    const receipt = await ctx.step("disburse-funds", disburseFunds, input);
    return { status: "DISBURSED", transferId: receipt.transferId };
  },
});
```

Triggering a workflow atomically inside your application's PostgreSQL transaction:

```ts
import { startWorkflowInTx } from "@chronograph/sdk/pg-tx";

await pgPool.query("BEGIN");
await pgPool.query("INSERT INTO payouts (id, status) VALUES ($1, 'PENDING')", [payoutId]);
await startWorkflowInTx(pgClient, {
  tenantId,
  workflowName: "vendor-payout",
  queue: "payments",
  idempotencyKey: `payout:${payoutId}`,
  input: { payoutId, iban, amountCents },
});
await pgPool.query("COMMIT");
```

---

## Measured Benchmarks (B1–B5)

Measured on **Apple M5 Max (18 cores, 48 GB RAM, macOS arm64)** against Floci RDS **PostgreSQL 17.12** (`synchronous_commit = on`, `shared_buffers = 128MB`, `max_wal_size = 1GB`). Full tables, knee-of-curve analysis, and reproduction instructions are in [docs/benchmarks.md](./docs/benchmarks.md).

| Suite | Workload | Measured Result |
| --- | --- | --- |
| **B1 — Direct Postgres** | 5-step workflow, 1→32 workers | **314 → 1,844 transitions/s** (commit p99 `3.19 → 17.02 ms`) |
| **B1 — Control-Plane HTTP** | 5-step workflow via Ed25519 RPC, 1→32 workers | Peaks at **988 transitions/s** @ 16w (p99 `3.95 ms`), saturates at 32w (`793/s`) |
| **B2 — Queue Bloat Soak** | 120s smoke soak (~1,070–1,110 transitions/s) | **125,913 transitions**, 5 autovacuums, p99 drift **-19%** (`7.86 → 6.37 ms`) |
| **B3 — Replay Depth Scaling** | 10 → 5,000 steps (`db_fetch` vs `js_replay`) | 100 steps: **2.28 ms** p95 · 1,000 steps: **26.39 ms** · 5,000 steps: **257.58 ms** |
| **B4 — Timer Burst Storm** | 10,000 simultaneous timers, 2 sweepers | Drained in **3.63 s** (**2,752.8 timers/s**; SLO `< 15 s`) |
| **B5 — Live ECS Chaos** | 100 workflows under 3 ECS `StopTask` kills | **100 / 100 completed** in 35.21 s · **0 duplicates** · **0 DLQ** |

---

## Repository Structure

| Path | Package / Purpose |
| --- | --- |
| `packages/protocol` | Zod wire schemas, codec, canonical JSON/SHA-256 helpers, OpenTelemetry tracing & propagation |
| `packages/db` | PostgreSQL 17 migrations (`0001`–`0004`), `FORCE RLS`, `SECURITY DEFINER` tx ingress, `SKIP LOCKED` repositories |
| `packages/core` | Deterministic microtask-quiescence replayer, per-branch intent cursor non-determinism detector, `fast-check` tests |
| `packages/sdk` | Strongly typed `defineWorkflow` / `defineActivity` SDK and `@chronograph/sdk/pg-tx` transactional client |
| `packages/worker` | HTTP-only worker runtime, Ed25519 token refresh, concurrency-bounded prefetch & SIGTERM drain, fail-closed shadow mocks |
| `packages/eslint-plugin` | `chronograph/no-nondeterministic-workflow-api` AST rule for `**/*.workflow.ts` |
| `apps/control-plane` | Fastify API, Worker RPC, HA Scheduler/Reaper, Redis/in-memory wakeup bus + SSE, OIDC + WebAuthn, Fork/Diff, static SPA host |
| `apps/web` | Vite + React 19 + TanStack Query/Router Time-Travel Debugger, Fork modal, Diff viewer, Passkey approvals, Kill-Worker UI |
| `apps/demo-worker` | `vendor-payout` reference workflow + activities (`fetch-invoice`, `verify-sanctions`, `disburse-funds`) |
| `apps/bench` | Reproducible B1–B5 saturation benchmark harness and Markdown report generator |
| `infra/` | OpenTofu AWS modules (VPC, RDS, ElastiCache, Cognito, ECS), Dockerfiles, and Floci bootstrap/seed scripts |
| `tests/` | Chaos (`SIGKILL` failover), security (cross-tenant RLS + software WebAuthn), and Playwright E2E walkthrough |

---

## Architecture Decision Records

1. [ADR-001: Explicit Step Primitives over V8 Isolates & Webpack Bundling](./docs/adr/001-explicit-steps-over-v8-isolates.md)
2. [ADR-002: PostgreSQL `SKIP LOCKED` & Monotonic Fencing Tokens over Dedicated Message Brokers](./docs/adr/002-skip-locked-and-fencing-over-broker.md)
3. [ADR-003: Disjoint Copy-on-Write History Segments for Fork-from-Step-N](./docs/adr/003-disjoint-cow-fork-segments.md)
4. [ADR-004: WebAuthn Challenge Binding to Approval Decision & Payload Hash](./docs/adr/004-webauthn-challenge-binding.md)
5. [ADR-005: Control-Plane-Mediated Workers & `SECURITY DEFINER` Transactional App-DB Ingress](./docs/adr/005-control-plane-mediated-workers-and-tx-ingress.md)

---

## Development & Test Suites

```bash
# Build, typecheck, lint, and unit/property tests (no Docker required)
pnpm build
pnpm typecheck
pnpm lint
pnpm test

# PostgreSQL 17 + Redis 7 integration & security suites (uses Testcontainers)
pnpm test:integration

# Multi-container SIGKILL chaos failover test (101 concurrent workflows)
pnpm test:chaos

# End-to-end Playwright walkthrough against live Floci stack (CDP Passkey, Fork/Diff, Kill-Worker, Jaeger)
pnpm test:e2e

# Re-run benchmarks B1–B5 and regenerate docs/benchmarks.md
pnpm --filter @chronograph/bench run b1
pnpm --filter @chronograph/bench run b2:smoke
pnpm --filter @chronograph/bench run b3
pnpm --filter @chronograph/bench run b4
pnpm --filter @chronograph/bench run b5
pnpm --filter @chronograph/bench run report
```
