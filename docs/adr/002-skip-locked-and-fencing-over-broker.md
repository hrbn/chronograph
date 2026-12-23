# ADR 002: PostgreSQL `SKIP LOCKED` & Monotonic Fencing Over a Separate Message Broker

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Separating event-history persistence (PostgreSQL) from task dispatch (Kafka, SQS, RabbitMQ, or Temporal's Matching service) introduces dual-write failure modes between appending a workflow event and publishing the corresponding task message. Teams must maintain transactional outbox relays and reconcile lost or duplicate broker deliveries.

Additionally, long-running workers can experience GC pauses, network partitions, or abrupt `SIGKILL` crashes while holding a task lease. When another worker reclaims the expired task, the original "zombie" worker may wake up and attempt to commit a duplicate completion.

## Decision

1. **PostgreSQL 17 Active-Only `task_queue`**: Workflow turns (`WORKFLOW_TURN`) and activities (`ACTIVITY`) are enqueued in the **exact same ACID transaction** that appends `WORKFLOW_STARTED`, `ACTIVITY_SCHEDULED`, `ACTIVITY_COMPLETED`, `TIMER_FIRED`, or `APPROVAL_RESOLVED` to `workflow_events`.
2. **Lease Claiming & Immediate Deletion**: Workers claim tasks via `SELECT ... FOR UPDATE SKIP LOCKED` over a leading-tenant partial index `(tenant_id, namespace, queue_name, queue_mode, task_type, available_at, id) WHERE status = 'PENDING'`. Completed rows are deleted immediately inside the completion transaction; exhausted rows move atomically to `dead_letter_tasks`. Per-table aggressive autovacuum (`autovacuum_vacuum_scale_factor = 0.02`, `autovacuum_analyze_scale_factor = 0.01`) bounds MVCC dead-tuple bloat.
3. **Monotonic `fence_token` Fencing**: Every claim increments `fence_token = fence_token + 1` and `attempt = attempt + 1`. Heartbeats, completions, failures, and `SIGTERM` releases are guarded by `WHERE id = $1 AND fence_token = $2 AND status = 'LEASED'`. Stale zombie commits receive `409 Conflict` (aborting `ActivityContext.signal`) and never produce duplicate events.
4. **Global 6-Table Lock Order**: Every mutating transaction (worker commits, approvals, cancels, and two-phase scheduler sweepers) acquires row locks strictly in order: `workflow_runs (ORDER BY id ASC)` -> `approval_requests` -> `timers` -> `pending_signals` -> `task_queue/dead_letter_tasks` -> `workflow_events`, eliminating `40P01` deadlocks.
5. **Ephemeral Redis for Wake-Ups Only**: Redis (`ioredis`) provides low-latency worker wake-ups and SSE fan-out, but holds zero durable state. When Redis is unavailable, `/readyz` remains `200`, `chronograph_redis_degraded` flips to `1`, and worker long-polls fall back cleanly to 1-second PostgreSQL polling.

## Consequences

- **Pros**: Zero dual-write bugs between history and task dispatch, strict at-least-once execution with zero duplicate history commits, minimal infrastructure footprint, and deterministic recovery verified under Docker `SIGKILL` chaos tests.
- **Cons**: Throughput is bounded by a single PostgreSQL primary's WAL group-commit and index contention ceiling (hundreds to low thousands of transitions/sec, quantified in [benchmarks.md](../benchmarks.md)). Workloads requiring tens of thousands of transitions/sec should adopt a horizontally sharded engine such as Temporal.
