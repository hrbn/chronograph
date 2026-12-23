# ADR 003: Disjoint copy-on-write segments for fork history (`run_fork_segments`)

Status: Accepted
Date: 2026-12-22

## Context

Chronograph's Time-Travel Debugger has a Fork-from-Step-N feature. An operator picks an earlier step in a failed or completed workflow and starts an isolated shadow run from that step. The operator can replace the step's output JSON and mock activities that have external side effects. The original event log doesn't change.

Copying the prefix rows on each fork (`INSERT ... SELECT ... WHERE seq <= N`) would duplicate megabytes of event payloads every time and increase storage and WAL volume. Walking `parent_run_id` with a recursive CTE would produce query plans that grow at `O(depth)`. It can also leak events past the cutoff when a grandchild forks from a child at a sequence number below the child's fork point.

## Decision

Chronograph stores fork history as materialized, disjoint segments in `chronograph.run_fork_segments(run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq)`. Each segment points at a range of sequence numbers in one source run's events, so a fork reuses its ancestors' event rows.

1. `start_run_v1` atomically creates one segment for every root run, `(ordinal = 0, source_run_id = run_id, from_seq = 1, to_seq = 2147483647)`.
2. To fork parent `P` at `forkedFromSeq = k`, the engine takes these steps.
   - It computes `clamp_seq = stepOverride ? k - 1 : k`.
   - It keeps the ancestor segments that match `WHERE seg.from_seq <= clamp_seq` and caps each upper bound at `to_seq = LEAST(seg.to_seq, clamp_seq)`. The cap prevents inverted ranges when forks are nested several levels deep.
   - It appends a tail segment for the child, `(source_run_id = child_id, from_seq = clamp_seq + 1, to_seq = 2147483647)`.
   - If the caller supplies `stepOverride`, the engine writes an ordinary `ACTIVITY_COMPLETED` event with `overrideMeta` to `child_id` at `seq = k`. This keeps all segments disjoint.
   - It rejects forks deeper than `MAX_FORK_DEPTH = 16`.
3. Reading a run's full history is one indexed range join, and its query plan has the same depth for every fork: `run_fork_segments JOIN workflow_events ON e.run_id = s.source_run_id AND e.seq BETWEEN s.from_seq AND s.to_seq ORDER BY e.seq ASC`.
4. Forked runs are isolated and fail closed. Each fork sets `is_shadow = true` and `workflow_id = "shadow:<run_id>"`, so it can't intercept live `pending_signals`. Its tasks go to `queue_mode = 'shadow'`, and only workers with shadow-scoped Ed25519 JWTs can claim them. Its approvals set `approval_requests.is_shadow = true`. An activity that isn't mocked fails with `UnmockedShadowActivityError` unless the activity declares `allowInShadow: true`.

## Consequences

A fork uses `O(1)` storage for event payloads, and history reads have constant query-plan depth. The original history is never modified, and `ON DELETE RESTRICT` prevents dangling parent pointers. Shadow replays can't trigger real external side effects such as bank disbursements.

A parent run can't be hard-deleted while active child forks reference it. Those shadow runs have to be retired first. `forked_from_seq` must fall on a clean step or turn completion boundary.
