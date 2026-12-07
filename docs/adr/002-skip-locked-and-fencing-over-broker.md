# ADR 002: PostgreSQL `SKIP LOCKED` and monotonic fencing over a message broker

Status: Accepted
Date: 2026-12-22

## Context

Storing event history in PostgreSQL and dispatching tasks through a separate system (Kafka, SQS, RabbitMQ, or Temporal's Matching service) creates a dual-write problem. The event append and the task publish can't commit atomically, so teams run transactional outbox relays and reconcile broker deliveries that were lost or duplicated.

A worker that holds a task lease can stall in a GC pause, lose its network connection, or die from `SIGKILL`. Once the lease expires, another worker claims the task. A stalled worker can then resume and try to commit a duplicate completion.

## Decision

1. Active tasks are rows in a PostgreSQL 17 `task_queue` table. Each `WORKFLOW_TURN` and `ACTIVITY` task is inserted in the same ACID transaction that appends `WORKFLOW_STARTED`, `ACTIVITY_SCHEDULED`, `ACTIVITY_COMPLETED`, `TIMER_FIRED`, or `APPROVAL_RESOLVED` to `workflow_events`.
2. Workers claim tasks with `SELECT ... FOR UPDATE SKIP LOCKED`. The query uses a partial index on `(tenant_id, namespace, queue_name, queue_mode, task_type, available_at, id) WHERE status = 'PENDING'`, with `tenant_id` as the leading column. The completion transaction deletes the finished row. A task that runs out of retries moves to `dead_letter_tasks` in one atomic step. Per-table autovacuum settings (`autovacuum_vacuum_scale_factor = 0.02`, `autovacuum_analyze_scale_factor = 0.01`) keep bloat from MVCC dead tuples low.
3. Each claim runs `fence_token = fence_token + 1` and `attempt = attempt + 1`. Heartbeats, completions, failures, and `SIGTERM` releases all filter on `WHERE id = $1 AND fence_token = $2 AND status = 'LEASED'`. A worker with a stale fence token gets `409 Conflict`, aborts `ActivityContext.signal`, and writes no duplicate events.
4. Every transaction that changes state takes row locks across 6 tables in the same order. The order is `workflow_runs` (`ORDER BY id ASC`), then `approval_requests`, `timers`, `pending_signals`, `task_queue` and `dead_letter_tasks`, and last `workflow_events`. This applies to worker commits, approvals, cancels, and the scheduler sweepers, which run in 2 phases. The fixed order prevents `40P01` deadlocks.
5. Redis (`ioredis`) holds no durable state. It only wakes workers and fans out SSE events. If Redis is down, `/readyz` still returns `200`, `chronograph_redis_degraded` changes to `1`, and worker long-polls fall back to polling PostgreSQL once per second.

## Consequences

The history append and the task insert commit together, so they can't disagree. Tasks run at least once, and history never receives a duplicate commit. The deployment needs little infrastructure. Docker chaos tests that send `SIGKILL` verify crash recovery.

Throughput is limited by WAL group commit and index contention on a single PostgreSQL primary. [benchmarks.md](../benchmarks.md) measures this limit at hundreds to low thousands of transitions per second. A horizontally sharded engine such as Temporal is a better fit for workloads that need tens of thousands per second.
