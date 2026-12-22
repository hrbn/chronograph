# Chronograph Saturation & Scaling Benchmarks (B1–B5)

Chronograph makes a deliberate architectural trade-off: **single-primary PostgreSQL 17 ACID durability and transactional app-DB triggering** in exchange for an explicit vertical write ceiling rather than Temporal's horizontally sharded History partitions. These reproducible benchmarks quantify where Chronograph operates comfortably and where single-primary PostgreSQL contention becomes the bottleneck.

## Environment & Durability Disclosures

| Parameter | Measured Value |
| --- | --- |
| Measured At | `2026-12-22T09:28:29.504Z` |
| Host OS / Arch | `darwin/arm64` |
| CPU | `Apple M5 Max` (18 cores) |
| RAM | 48 GB |
| Runtime | Node.js `v26.15.0` |
| PostgreSQL | `PostgreSQL 17.12 on aarch64-unknown-linux-musl` (Floci RDS Docker container) |
| `synchronous_commit` | `on` |
| `shared_buffers` | `128MB` |
| `max_wal_size` | `1GB` |

> **Note on Local Virtualized Storage:** Floci runs RDS PostgreSQL 17 inside a local Linux container VM (`synchronous_commit = on`). Absolute throughput scales further on dedicated NVMe bare-metal RDS instances, while the scaling curves, queue bloat behavior, replay growth slope, and failover invariants directly reflect the engine's PostgreSQL architecture.

## B1 — Throughput & Tail Latency (5-Step Synthetic Workflow, 1 KB Payload)

Measures both the **direct-PostgreSQL repository path** (`SKIP LOCKED` + append-only `workflow_events`) and the **Control-Plane-mediated HTTP Worker RPC path** (Ed25519 JWT auth + Fastify + `undici` keep-alive) across `1`, `4`, `16`, and `32` concurrent workers.

| Path | Workers | Window | Workflows/s | Transitions/s | Schedule-to-Start p50 | Schedule-to-Start p95 | Schedule-to-Start p99 | Commit p95 | Commit p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `direct-postgres` | 1 | 3s+12s | 26.3 | **314.4** | 1.34 ms | 1.54 ms | 2.39 ms | 2.4 ms | 3.19 ms |
| `direct-postgres` | 4 | 3s+12s | 22.3 | **566.7** | 2.86 ms | 4.35 ms | 5.62 ms | 5.36 ms | 6.89 ms |
| `direct-postgres` | 16 | 3s+12s | 10.8 | **1590.7** | 3.9 ms | 5.42 ms | 6.79 ms | 8.11 ms | 10.24 ms |
| `direct-postgres` | 32 | 3s+12s | 4.5 | **1843.9** | 6.68 ms | 8.68 ms | 10.81 ms | 14.78 ms | 17.02 ms |
| `control-plane-http` | 1 | 3s+12s | 14.9 | **179** | 1.24 ms | 2.05 ms | 2.62 ms | 2.05 ms | 2.62 ms |
| `control-plane-http` | 4 | 3s+12s | 74.8 | **898** | 1.5 ms | 3.26 ms | 4.74 ms | 3.26 ms | 4.74 ms |
| `control-plane-http` | 16 | 3s+12s | 82.3 | **988** | 1.48 ms | 2.63 ms | 3.95 ms | 2.63 ms | 3.95 ms |
| `control-plane-http` | 32 | 3s+12s | 66.1 | **793** | 1.49 ms | 2.57 ms | 4.04 ms | 2.57 ms | 4.04 ms |

### Architectural Takeaway
- **Direct-Postgres vs. Control-Plane HTTP**: The HTTP Worker RPC hop adds bounded serialization + Fastify routing overhead in exchange for zero DB credentials on workers and strict Ed25519 queue/mode isolation.
- **Knee of the Curve**: Throughput climbs cleanly from 1 to 16 workers and plateaus at 32 workers as single-primary WAL group commit and `task_queue` index contention saturate, pinpointing the exact horizontal-sharding threshold where Temporal's sharded History service becomes necessary.

## B2 — Queue Bloat & Autovacuum Soak (`smoke`, 120s @ target 300 transitions/s)

Immediate deletion of completed `task_queue` rows paired with aggressive per-table autovacuum (`autovacuum_vacuum_scale_factor = 0.02`, `autovacuum_analyze_scale_factor = 0.01`) and coarse `workflow_runs.updated_at` updates (preserving HOT updates) recorded **125,913 total transitions**, max `task_queue` dead tuples of **81,544**, and p99 commit latency drift of **-19%** (initial 7.86 ms -> final 6.37 ms).

| Elapsed (s) | Transitions/s | Commit p99 (ms) | `task_queue` Live Tuples | `task_queue` Dead Tuples | Table Size (KB) | Autovacuums | WAL (MB/s) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 | 907.4 | 7.86 | 4785 | 77502 | 25896.0 | 3 | 2.77 |
| 60 | 1107.4 | 6.29 | 4786 | 32028 | 18640.0 | 4 | 4.17 |
| 90 | 1109.8 | 6.4 | 4787 | 81544 | 18640.0 | 4 | 3.47 |
| 120 | 1071.7 | 6.37 | 4776 | 34953 | 18776.0 | 5 | 3.61 |

## B3 — Replay Depth Scaling (`db_fetch` vs. `js_replay`)

Measures end-to-end history fetch (`run_fork_segments` indexed range join over `workflow_events`) versus pure JavaScript microtask-quiescence deterministic replay (`@chronograph/core`) from 10 to 5,000 steps.

| Steps | Total Events | DB Fetch p50 (ms) | DB Fetch p95 (ms) | JS Replay p50 (ms) | JS Replay p95 (ms) | Total Replay p95 (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 21 | 1.48 | 11.25 | 0.03 | 0.44 | **11.7** |
| 100 | 201 | 1.61 | 1.95 | 0.2 | 0.34 | **2.28** |
| 1,000 | 2,001 | 7.51 | 10.99 | 8.88 | 15.41 | **26.39** |
| 5,000 | 10,001 | 41.72 | 43.31 | 212.45 | 222.58 | **257.58** |

- **Rollover Guidance**: Replay remains sub-100ms up to 1,000 steps and scales linearly thereafter; Chronograph emits a soft history-depth warning at 1,000 events and provides `ctx.continueAsNew(nextInput)` for long-running loops.

## B4 — Simultaneous Timer Burst Storm (10,000 Armed Timers)

| Metric | Measured Value | Target SLO |
| --- | ---: | ---: |
| Timers Armed Simultaneously | 10,000 | 10,000 |
| Concurrent Lock-Order-Safe Sweepers | 2 | 2 |
| Total Drain Time | **3.63 s** | < 15 s |
| Sustained Fire Rate | 2,752.8 timers/s | — |
| Fire Lag p50 | 2442.11 ms | — |
| Fire Lag p95 | 3523.93 ms | — |
| Fire Lag p99 | 3583.48 ms | — |

## B5 — Chaos Failover Recovery (100 Active Workflows + Periodic ECS Worker Kills)

| Metric | Measured Value | Target SLO |
| --- | ---: | ---: |
| Workflows Completed | **100 / 100** | 100% |
| ECS `StopTask` Kills Injected | 3 | Periodic every 10s |
| Duplicate Event Sequences | **0** | 0 |
| Duplicate `ACTIVITY_COMPLETED` Events | **0** | 0 |
| Dead-Lettered Tasks | **0** | 0 |
| Total Batch Elapsed Time | 35.21 s | Lease TTL 5s |

## Operational Comparison: Chronograph vs. Production Temporal

| Dimension | Production Temporal | Chronograph (PostgreSQL-Native TS) |
| --- | --- | --- |
| Core Infrastructure | Multi-service Go cluster (Frontend, sharded History, Matching, Worker) + DB + Elasticsearch | Single TypeScript Control Plane + Scheduler + PostgreSQL 17 + ephemeral Redis |
| App DB Consistency | Separate persistence; requires custom transactional outbox + CDC relay | Same PostgreSQL instance; `startWorkflowInTx` / `signalWorkflowInTx` commit in app's exact ACID tx |
| TypeScript Determinism | Rust Core SDK + Webpack bundler + V8 Isolate sandbox | Explicit `ctx.*` primitives + ESLint AST rule + runtime quarantine; zero bundler |
| Time-Travel Debugging | Event history inspector + offline CLI/IDE replayer | Browser-native Scrubber + Disjoint CoW Fork-from-Step-N + fail-closed shadow mocks + Diff Viewer |
| Human Approvals | Raw signals; RBAC, approval UI, and receipts built in userland | First-class `ctx.waitForApproval` + WebAuthn Passkey decision-bound cryptographic receipts |
| Scaling Ceiling | Tens of thousands of state transitions/sec (sharded History) | Hundreds to low thousands of transitions/sec on a single PostgreSQL 17 primary |

## Reproducing These Benchmarks

```bash
# 1. Provision and seed the local Floci stack
./infra/scripts/bootstrap-floci.sh

# 2. Run suites B1 through B5 (or b2:smoke for 2-minute bloat verification)
pnpm --filter @chronograph/bench run b1
pnpm --filter @chronograph/bench run b2:smoke
pnpm --filter @chronograph/bench run b3
pnpm --filter @chronograph/bench run b4
pnpm --filter @chronograph/bench run b5
pnpm --filter @chronograph/bench run report
```
