# ADR 003: Materialized Disjoint Copy-on-Write Fork Segments (`run_fork_segments`)

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Chronograph's Time-Travel Debugger enables **Fork-from-Step-N**: scrubbing back to an earlier step in a failed or completed workflow, optionally overriding a step's output JSON, mocking external side-effect activities, and launching an isolated shadow execution without mutating the original run's immutable event log.

Two naive implementations have major flaws:
- **Prefix-Row Copy (`INSERT ... SELECT ... WHERE seq <= N`)** duplicates potentially megabytes of historical event payloads on every fork, amplifying storage and WAL writes.
- **Recursive CTE over `parent_run_id`** suffers from `O(depth)` query plan degradation and subtle cutoff-leak bugs when a grandchild forks a child at an *earlier* sequence number than the child's original fork point.

## Decision

Chronograph uses **materialized disjoint copy-on-write segments** in `chronograph.run_fork_segments(run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq)`:

1. **Root Self-Segment**: Every root run receives `(ordinal = 0, source_run_id = run_id, from_seq = 1, to_seq = 2147483647)` atomically inside `start_run_v1`.
2. **Clamped Disjoint Materialization on Fork**: When forking parent `P` at `forkedFromSeq = k`:
   - `clamp_seq = stepOverride ? k - 1 : k`.
   - Ancestor segments are filtered with `WHERE seg.from_seq <= clamp_seq` and clamped to `to_seq = LEAST(seg.to_seq, clamp_seq)`, eliminating inverted ranges on multi-level fork-of-a-fork chains.
   - A new child tail segment `(source_run_id = child_id, from_seq = clamp_seq + 1, to_seq = 2147483647)` is appended.
   - If `stepOverride` is supplied, a standard `ACTIVITY_COMPLETED` event carrying `overrideMeta` is written directly to `child_id` at `seq = k`, keeping all segments strictly disjoint.
   - Fork depth is capped at `MAX_FORK_DEPTH = 16`.
3. **Flat Indexed History Reads**: Reading any run's stitched history executes a single flat range join (`run_fork_segments JOIN workflow_events ON e.run_id = s.source_run_id AND e.seq BETWEEN s.from_seq AND s.to_seq ORDER BY e.seq ASC`) with constant query-plan depth.
4. **Fail-Closed Shadow Isolation**: Forked runs set `is_shadow = true`, `workflow_id = "shadow:<run_id>"` (preventing live `pending_signals` hijacking), enqueue tasks on `queue_mode = 'shadow'` (claimed exclusively by shadow-scoped Ed25519 worker JWTs), isolate shadow approvals via `approval_requests.is_shadow = true`, and fail closed with `UnmockedShadowActivityError` on any unmocked activity unless `allowInShadow: true` is declared.

## Consequences

- **Pros**: `O(1)` event-payload storage per fork, constant-depth indexed reads, immutable original history (`ON DELETE RESTRICT` prevents dangling parent pointers), and zero risk of a shadow replay firing real external side effects (e.g., bank disbursements).
- **Cons**: Parent runs referenced by active child forks cannot be hard-deleted until dependent shadow runs are retired; `forked_from_seq` is restricted to clean step/turn completion boundaries.
