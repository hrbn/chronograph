# Chronograph

Chronograph is a self-hosted durable execution engine for TypeScript workflows. It keeps all workflow state in a single PostgreSQL 17 primary, and its workflows can run for days and survive worker crashes. It's built for teams that don't need Temporal's sharded history partitions.

- `startWorkflowInTx` and `signalWorkflowInTx` start or signal a workflow in the same PostgreSQL `COMMIT` as your application's write. This removes the dual-write problem without an outbox or CDC relay.
- Workflows are plain Node.js TypeScript with no Webpack bundle and no V8 isolate. They call explicit primitives (`ctx.activity`, `ctx.sleep`, `ctx.all`, `ctx.race`, `ctx.waitForSignal`, `ctx.waitForApproval`, `ctx.now`, `ctx.randomUuid`, `ctx.patched`, `ctx.continueAsNew`). `@chronograph/eslint-plugin` flags nondeterministic APIs, and the replayer detects nondeterminism at runtime.
- The web debugger can scrub to any past step of a run. From there you can override an activity's output, mock activities that have side effects, or inject synthetic signals. You then fork the run at a boundary where no commands are open. The fork runs on an isolated `shadow` worker queue, and its history is stored as copy-on-write segments that cost `O(1)` to create. The debugger shows a live diff against the production run, which the fork never modifies.
- `ctx.waitForApproval` pauses a workflow until an approver with the required RBAC role signs a WebAuthn passkey challenge. The challenge is bound to `(nonce, approval_id, run_id, scheduled_seq, decision, payload_digest)`, and the verified assertion is stored as a receipt in the append-only event log.
- `@chronograph/bench` has 5 reproducible benchmark suites. They measure PostgreSQL throughput, autovacuum bloat, replay time by history depth, how fast a burst of timers drains, and recovery when ECS tasks are stopped mid-run.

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
│ · worker-shadow(x1) │ (zero DB creds)│ · OIDC + WebAuthn + RBAC      │      Pub/Sub + Rate Limit
│   fail-closed mocks │                │ · Fork/Diff + SSE Stream      │◄───────────► Redis 7 (Valkey)
└─────────────────────┘                └──────────────┬────────────────┘   (non-authoritative, safe fallback)
                                                      │
         ┌────────────────────────────┐               │ Pool (RLS app role + system role)
         │ HA Scheduler & Reaper (x2) │───────────────▼──────────────────────────────┐
         │ · Timer wheel sweeper      │   PostgreSQL 17 (Authoritative Store)        │
         │ · Stale lease reaper       │   · workflow_runs · workflow_events          │
         │ · Signal timeout sweeper   │   · task_queue (SKIP LOCKED + fence_token)   │
         └────────────────────────────┘   · run_fork_segments · approval_requests    │
                                          · FORCE ROW LEVEL SECURITY per tenant      │
                                          └──────────────────────────────────────────┘
```

Workers never connect to PostgreSQL. Every lease, event fetch, heartbeat, completion, failure, and release goes through the control plane. Each worker authenticates with a short-lived Ed25519 JWT scoped to `(tenant_id, namespace, queues[], queue_mode, worker_build_id)`.

## Quickstart on a local Floci AWS stack

The bootstrap script uses OpenTofu to provision the full local infrastructure against [Floci](https://github.com/hectorvent/floci) in under 5 minutes. That includes a VPC, RDS PostgreSQL 17, ElastiCache Valkey (Redis), a Cognito OIDC user pool, and the ECS services `control-plane`, `scheduler`, `worker-live`, `worker-shadow`, and `jaeger`.

### Prerequisites

- Docker (Docker Desktop or OrbStack)
- Node.js 22.0.0 or later
- pnpm 12.x (`corepack enable`)
- OpenTofu (`tofu`), which is optional. Without it, the bootstrap script runs `ghcr.io/opentofu/opentofu:1.9` in Docker.

### 1. Install, provision, and seed

```bash
pnpm install
pnpm build
./infra/scripts/bootstrap-floci.sh
```

The bootstrap script builds the Docker images, starts Floci, and runs `tofu apply`. It then applies SQL migrations `001` to `007` and seeds Cognito users, tenant memberships, and demo runs. It finishes when `http://localhost:8080/readyz` reports ready. The control plane also serves `/livez`.

### 2. Open the consoles

| Service | URL | Notes |
| --- | --- | --- |
| Chronograph web UI and API | http://localhost:8080 | The SPA, SSE, and API share one origin |
| Jaeger traces | http://localhost:16686 | Services are `chronograph-control-plane`, `chronograph-scheduler`, `chronograph-worker-live`, and `chronograph-worker-shadow` |
| Prometheus metrics | http://localhost:8080/metrics | Includes `chronograph_redis_degraded`, `chronograph_transitions_total`, and histograms for replay time and schedule-to-start latency |

All seeded demo accounts use the password `DemoPassword123!`.

| Email | Roles |
| --- | --- |
| `admin@demo.local` | `tenant_admin`, `operator`, `finance_approver`, `viewer` |
| `approver@demo.local` | `finance_approver`, `viewer` |
| `operator@demo.local` | `operator`, `viewer` |
| `viewer@demo.local` | `viewer` |

### 3. Walk through the demo

#### Approve a $1,500 vendor payout with a passkey

1. Open http://localhost:8080 and sign in as `admin@demo.local`.
2. In Chrome DevTools, open More tools, then WebAuthn, and check "Enable virtual authenticator environment". Add an authenticator with protocol `ctap2` and transport `internal`, with resident key and user verification enabled.
3. Go to Approval Inbox, click Enroll Passkey, and approve the $1,500 vendor payout with a passkey step-up.
4. Open the run in the Time-Travel Scrubber. Its `APPROVAL_RESOLVED` event holds the WebAuthn receipt (`credentialId`, `signCount`, `userVerified`, `payloadDigest`).

#### Fix a failed run with Fork-from-Step-N

1. Open a failed `vendor-payout` run, or start one. The run fails at `disburse-funds` because the IBAN is malformed.
2. In the Time-Travel Scrubber, select `fetch-invoice` (`ACTIVITY_COMPLETED`) and click Fork from Step.
3. Replace the output JSON with a valid IBAN. The modal picks the clean boundary after the parallel branches, where no commands are open. You can also mock activities such as `disburse-funds` and add synthetic signals.
4. The `shadow` worker completes the forked run, and the original run doesn't change. Click Compare vs Parent to open the Diff Viewer, which marks the shared prefix `MATCH` and everything after it `DIVERGED`.

#### Stop a worker mid-run

On the Runs & Chaos page, open the "Live Chaos: Kill ECS Worker" panel and click Kill Worker, which calls Floci ECS `StopTask`. The panel shows active leases as a surviving or replacement worker takes over the stopped worker's tasks. No side effect runs twice.

#### View traces

Open http://localhost:16686 to see correlated OpenTelemetry traces and span links across the control plane, the scheduler, and both workers.

### Teardown

```bash
docker rm -f chronograph-floci chronograph-pg-proxy $(docker ps -aq --filter name=floci-aws-) 2>/dev/null || true
```

## Writing a workflow

A workflow is a TypeScript module named `*.workflow.ts`. `@chronograph/eslint-plugin` checks these modules statically.

```ts
import { defineActivity, defineWorkflow } from "@chronograph/sdk";
import { z } from "zod";

export const disburseFundsActivity = defineActivity({
  name: "disburse-funds",
  input: z.object({ invoiceId: z.string(), iban: z.string(), amountCents: z.number() }),
  output: z.object({ transferId: z.string() }),
  async run(ctx, input) {
    // Runs on worker; ctx.idempotencyKey = `${runId}:${scheduledSeq}`
    return { transferId: `tx_${ctx.idempotencyKey}` };
  },
});

export const vendorPayoutWorkflow = defineWorkflow({
  name: "vendor-payout",
  queue: "payments",
  input: z.object({ invoiceId: z.string(), vendorId: z.string(), iban: z.string(), amountCents: z.number() }),
  async run(ctx, input) {
    const startedAt = await ctx.now();

    // Parallel deterministic fan-out with named branches
    const { invoice, sanctions } = await ctx.all({
      invoice: (b) => b.activity(fetchInvoiceActivity, input),
      sanctions: (b) => b.activity(verifySanctionsActivity, { vendorId: input.vendorId }),
    });

    if (sanctions.flagged) return { status: "BLOCKED_SANCTIONS" as const };

    // First-class WebAuthn Passkey approval gate for payouts >= $1,000
    if (invoice.amountCents >= 100_000) {
      const approval = await ctx.waitForApproval("finance-payout-approval", {
        requiredRole: "finance_approver",
        requirePasskey: true,
        timeout: "72h",
        payload: { invoiceId: invoice.invoiceId, amountCents: invoice.amountCents, iban: invoice.iban },
      });
      if (approval.decision !== "APPROVED") return { status: "REJECTED" as const };
    }

    // Safe rolling deploys for in-flight runs
    if (await ctx.patched("v2-iban-checksum")) {
      await ctx.activity(validateIbanActivity, { iban: invoice.iban });
    }

    const transfer = await ctx.activity(disburseFundsActivity, {
      invoiceId: invoice.invoiceId,
      iban: invoice.iban,
      amountCents: invoice.amountCents,
    });
    return { status: "DISBURSED" as const, transferId: transfer.transferId, startedAt: startedAt.toISOString() };
  },
});
```

`fetchInvoiceActivity` and `verifySanctionsActivity` are defined in [apps/demo-worker/src/activities/payout.activities.ts](./apps/demo-worker/src/activities/payout.activities.ts).

To start a workflow inside your application's PostgreSQL transaction, pass the transaction to `startWorkflowInTx`. The workflow starts only if the transaction commits.

```ts
import { fromPg, startWorkflowInTx } from "@chronograph/sdk/pg-tx";

await pgClient.query("BEGIN");
await pgClient.query("INSERT INTO payouts (id, status) VALUES ($1, 'PENDING')", [invoiceId]);
await startWorkflowInTx(vendorPayoutWorkflow, { invoiceId, vendorId, iban, amountCents }, {
  tx: fromPg(pgClient),
  tenantId,
  workflowId: `payout-${invoiceId}`,
  idempotencyKey: `payout:${invoiceId}`,
});
await pgClient.query("COMMIT");
```

## Benchmarks

The benchmarks ran on an Apple M5 Max (18 cores, 48 GB RAM, macOS arm64) against Floci RDS PostgreSQL 17.12 with `synchronous_commit = on`, `shared_buffers = 128MB`, and `max_wal_size = 1GB`. [docs/benchmarks.md](./docs/benchmarks.md) has the full tables, the knee-of-curve analysis, and instructions for reproducing each run.

| Suite | Workload | Result |
| --- | --- | --- |
| B1, direct PostgreSQL | 5-step workflow, 1 to 32 workers | 308 to 1,182.6 transitions/s (25.7 to 98.7 workflows/s). Schedule p99 rises from 23 to 423 ms and commit p99 from 3.64 to 54.55 ms. |
| B1, control-plane HTTP | 5-step workflow over Ed25519 RPC, 1 to 32 workers | Peaks at 837 transitions/s (69.8 workflows/s) with 4 workers, with schedule p99 of 8 ms and commit p99 of 8.06 ms. Saturates by 32 workers at 548 transitions/s. |
| B2, queue bloat soak | 120 s smoke soak paced at 300 transitions/s | 36,055 transitions (299.7 to 300.8/s). Dead tuples peak at 11,985, WAL runs at 1.15 to 2.3 MB/s, and p99 moves from 13.27 to 14.68 ms. |
| B3, replay depth | 10 to 5,000 steps (`db_fetch`, `http_fetch`, `js_replay`) | Total replay p95 is 3.88 ms at 100 steps, 26.82 ms at 1,000 steps, and 171.95 ms at 5,000 steps. HTTP fetch p95 at those depths is 2.89, 13.38, and 55.05 ms. |
| B4, timer burst | 10,000 timers due at once, 2 sweepers | Drained in 6.19 s (1,616.6 timers/s) against an SLO of 15 s. |
| B5, live ECS chaos | 100 workflows, 2 ECS `StopTask` kills | All 100 completed in 18.34 s with 0 duplicates and 0 dead-lettered tasks. |

## Repository structure

| Path | Contents |
| --- | --- |
| `packages/protocol` | Zod wire schemas that are safe to load in browsers, a pure-JS SHA-256 and SuperJSON codec, event and role constants, and a server-only `/telemetry` export for OTel and Prometheus |
| `packages/db` | PostgreSQL 17 migrations (`001` to `007`), `FORCE RLS`, the `SECURITY DEFINER` ingress functions, and `SKIP LOCKED` repositories that follow the global lock order |
| `packages/core` | The deterministic replayer, which drains microtasks until none are queued, plus schema validation for `ctx.waitForSignal`, `ctx.race` ordered by sequence number, and `fast-check` property tests |
| `packages/sdk` | Typed `defineWorkflow` and `defineActivity` APIs and the `@chronograph/sdk/pg-tx` transactional client |
| `packages/worker` | The HTTP-only worker runtime. It refreshes Ed25519 tokens, long-polls with jitter, prefetches up to a concurrency limit, drains on `SIGTERM`, and fails closed on unmocked activities in shadow mode. |
| `packages/eslint-plugin` | The `chronograph/no-nondeterministic-workflow-api` AST rule for `**/*.workflow.ts` |
| `apps/control-plane` | The Fastify API, scoped worker RPC, the HA scheduler and reaper, Redis sliding-window rate limits, the Redis WakeupBus and SSE, OIDC and WebAuthn, fork and diff, and static hosting for the SPA |
| `apps/web` | The Time-Travel Debugger (Vite, React 19, TanStack Query and Router), the fork modal with mocks and synthetic signals, the diff viewer, passkey approvals, and the Kill Worker UI |
| `apps/demo-worker` | The `vendor-payout` reference workflow and its activities (`fetch-invoice`, `verify-sanctions`, `disburse-funds`) |
| `apps/bench` | The B1 to B5 benchmark harness and the Markdown report generator |
| `infra/` | OpenTofu AWS modules (VPC, RDS, ElastiCache, Cognito, ECS), Dockerfiles, and the Floci bootstrap and seed scripts |
| `tests/` | Chaos tests (`SIGKILL` failover), security tests (cross-tenant RLS, worker scope isolation, software WebAuthn), and the Playwright E2E walkthrough |

## API reference and ADRs

The [TypeScript API reference](./docs/api/README.md) is Markdown generated by TypeDoc for `@chronograph/sdk`, `@chronograph/core`, `@chronograph/protocol`, and `@chronograph/worker`. `pnpm docs:generate` rebuilds it, and `pnpm docs:check` fails on any TypeDoc warning.

1. [ADR 001: Explicit durable primitives over V8 isolate sandboxes](./docs/adr/001-explicit-steps-over-v8-isolates.md)
2. [ADR 002: PostgreSQL `SKIP LOCKED` and monotonic fencing over a message broker](./docs/adr/002-skip-locked-and-fencing-over-broker.md)
3. [ADR 003: Disjoint copy-on-write segments for fork history](./docs/adr/003-disjoint-cow-fork-segments.md)
4. [ADR 004: WebAuthn step-up challenges bound to the approval decision](./docs/adr/004-webauthn-challenge-binding.md)
5. [ADR 005: Control-plane HTTP workers and `SECURITY DEFINER` transactional ingress](./docs/adr/005-control-plane-mediated-workers-and-tx-ingress.md)

## Development and tests

```bash
# Build, typecheck, lint, and unit/property tests (no Docker required)
pnpm build
pnpm typecheck
pnpm lint
pnpm test

# PostgreSQL 17 + Redis 7 integration & security suites (uses Testcontainers)
pnpm test:integration

# Multi-container SIGKILL chaos failover test (100 concurrent workflows)
pnpm test:chaos

# End-to-end Playwright walkthrough against live Floci stack (CDP Passkey, Fork/Diff, Kill-Worker, Jaeger)
pnpm test:e2e

# Re-run benchmarks B1 to B5 and regenerate docs/benchmarks.md
pnpm --filter @chronograph/bench run b1
pnpm --filter @chronograph/bench run b2:smoke
pnpm --filter @chronograph/bench run b3
pnpm --filter @chronograph/bench run b4
pnpm --filter @chronograph/bench run b5
pnpm --filter @chronograph/bench run report
```
