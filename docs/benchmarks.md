# Chronograph Saturation & Scaling Benchmarks (B1–B5)

Chronograph makes a deliberate architectural trade-off: **single-primary PostgreSQL 17 ACID durability and transactional app-DB triggering** in exchange for an explicit vertical write ceiling rather than Temporal's horizontally sharded History partitions. These reproducible benchmarks quantify where Chronograph operates comfortably and where single-primary PostgreSQL contention becomes the bottleneck.

## Environment & Durability Disclosures

| Parameter | Measured Value |
| --- | --- |
| Measured At | `2026-12-22T10:53:46.835Z` |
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
| `direct-postgres` | 1 | 3s+12s | 25.7 | **308** | 13 ms | 18 ms | 23 ms | 3.1 ms | 3.64 ms |
| `direct-postgres` | 4 | 3s+12s | 57.6 | **690.4** | 6 ms | 17 ms | 23 ms | 5.75 ms | 7.63 ms |
| `direct-postgres` | 16 | 3s+12s | 96.6 | **1161.1** | 8 ms | 89 ms | 121 ms | 16.05 ms | 20.87 ms |
| `direct-postgres` | 32 | 3s+12s | 98.7 | **1182.6** | 16 ms | 245 ms | 423 ms | 28.8 ms | 54.55 ms |
| `control-plane-http` | 1 | 3s+12s | 9.2 | **110** | 4 ms | 14 ms | 251 ms | 5.15 ms | 7.65 ms |
| `control-plane-http` | 4 | 3s+12s | 69.8 | **837** | 3 ms | 6 ms | 8 ms | 6.4 ms | 8.06 ms |
| `control-plane-http` | 16 | 3s+12s | 64.6 | **775** | 11 ms | 20 ms | 25 ms | 30.16 ms | 34.18 ms |
| `control-plane-http` | 32 | 3s+12s | 45.7 | **548** | 10 ms | 20 ms | 25 ms | 41.59 ms | 47.2 ms |

### Architectural Takeaway
- **Direct-Postgres vs. Control-Plane HTTP**: The HTTP Worker RPC hop adds bounded serialization + Fastify routing overhead in exchange for zero DB credentials on workers and strict Ed25519 queue/mode isolation.
- **Knee of the Curve**: Throughput climbs cleanly from 1 to 16 workers and plateaus at 32 workers as single-primary WAL group commit and `task_queue` index contention saturate, pinpointing the exact horizontal-sharding threshold where Temporal's sharded History service becomes necessary.

## B2 — Queue Bloat & Autovacuum Soak (`smoke`, 120s @ target 300 transitions/s)

Immediate deletion of completed `task_queue` rows paired with aggressive per-table autovacuum (`autovacuum_vacuum_scale_factor = 0.02`, `autovacuum_analyze_scale_factor = 0.01`) and coarse `workflow_runs.updated_at` updates (preserving HOT updates) recorded **36,055 total transitions**, max `task_queue` dead tuples of **11,985**, and p99 commit latency drift of **10.6%** (initial 13.27 ms -> final 14.68 ms).

| Elapsed (s) | Transitions/s | Commit p99 (ms) | `task_queue` Live Tuples | `task_queue` Dead Tuples | Table Size (KB) | Autovacuums | WAL (MB/s) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 | 300.8 | 13.27 | 2178 | 1728 | 19376.0 | 4 | 2.3 |
| 60 | 300.5 | 14.75 | 5259 | 11626 | 19512.0 | 4 | 1.17 |
| 90 | 300.6 | 14.88 | 8332 | 2216 | 19680.0 | 5 | 1.19 |
| 120 | 299.7 | 14.68 | 11391 | 11985 | 19768.0 | 5 | 1.15 |

## B3 — Replay Depth Scaling (`db_fetch` vs. `js_replay`)

Measures end-to-end history fetch (`run_fork_segments` indexed range join over `workflow_events`) versus pure JavaScript microtask-quiescence deterministic replay (`@hrbn/chronograph-core`) from 10 to 5,000 steps.

| Steps | Total Events | DB Fetch p50 (ms) | DB Fetch p95 (ms) | HTTP Fetch p95 (ms) | JS Replay p50 (ms) | JS Replay p95 (ms) | Total Replay p95 (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 21 | 1.39 | 8 | 51.48 | 0.25 | 0.75 | **8.75** |
| 100 | 201 | 1.74 | 2.39 | 2.89 | 1.54 | 2.08 | **3.88** |
| 1,000 | 2,001 | 6.48 | 8.35 | 13.38 | 17.29 | 19.22 | **26.82** |
| 5,000 | 10,001 | 25.67 | 27.58 | 55.05 | 143.63 | 144.37 | **171.95** |

- **Rollover Guidance**: Replay remains sub-100ms up to 1,000 steps and scales linearly thereafter; Chronograph emits a soft history-depth warning at 1,000 events and provides `ctx.continueAsNew(nextInput)` for long-running loops.

## B4 — Simultaneous Timer Burst Storm (10,000 Armed Timers)

| Metric | Measured Value | Target SLO |
| --- | ---: | ---: |
| Timers Armed Simultaneously | 10,000 | 10,000 |
| Concurrent Lock-Order-Safe Sweepers | 2 | 2 |
| Total Drain Time | **6.19 s** | < 15 s |
| Sustained Fire Rate | 1,616.6 timers/s | — |
| Fire Lag p50 | 4453.71 ms | — |
| Fire Lag p95 | 5876.8 ms | — |
| Fire Lag p99 | 6136.81 ms | — |

## B5 — Chaos Failover Recovery (100 Active Workflows + Periodic ECS Worker Kills)

| Metric | Measured Value | Target SLO |
| --- | ---: | ---: |
| Workflows Completed | **100 / 100** | 100% |
| ECS `StopTask` Kills Injected | 2 | Periodic every 10s |
| Duplicate Event Sequences | **0** | 0 |
| Duplicate `ACTIVITY_COMPLETED` Events | **0** | 0 |
| Dead-Lettered Tasks | **0** | 0 |
| Total Batch Elapsed Time | 18.34 s | Lease TTL 5s |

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
pnpm --filter @hrbn/chronograph-bench run b1
pnpm --filter @hrbn/chronograph-bench run b2:smoke
pnpm --filter @hrbn/chronograph-bench run b3
pnpm --filter @hrbn/chronograph-bench run b4
pnpm --filter @hrbn/chronograph-bench run b5
pnpm --filter @hrbn/chronograph-bench run report
```
