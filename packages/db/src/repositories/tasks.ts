import type pg from "pg";
import {
  canonicalJsonDigest,
  type ClaimedTask,
  type CompleteActivityRequest,
  type CompleteTurnRequest,
  type EncodedPayload,
  type FailTaskRequest,
  type MockOverridesMap,
  type QueueMode,
  type TaskType,
  type TraceContext,
} from "@chronograph/protocol";
import { appendWorkflowEvent } from "./events.js";

export interface WakeupHint {
  tenantId: string;
  queueName: string;
  queueMode: QueueMode;
  taskType: TaskType;
  runId?: string;
}

export async function enqueueCoalescedWorkflowTurn(
  client: pg.PoolClient,
  run: {
    id: string;
    tenantId: string;
    namespace: string;
    queueName: string;
    isShadow: boolean;
    traceContext?: TraceContext | null;
  },
): Promise<{ enqueued: boolean }> {
  const queueMode: QueueMode = run.isShadow ? "shadow" : "live";
  const ins = await client.query<{ id: string }>(
    `INSERT INTO chronograph.task_queue (
       tenant_id, namespace, queue_name, queue_mode, task_type,
       run_id, payload_json, status, trace_context
     ) VALUES ($1, $2, $3, $4, 'WORKFLOW_TURN', $5, '{}'::jsonb, 'PENDING', $6::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      run.tenantId,
      run.namespace,
      run.queueName,
      queueMode,
      run.id,
      run.traceContext ? JSON.stringify(run.traceContext) : null,
    ],
  );
  if (ins.rows.length > 0) {
    return { enqueued: true };
  }
  await client.query(
    `UPDATE chronograph.workflow_runs
     SET has_pending_events = true
     WHERE id = $1`,
    [run.id],
  );
  return { enqueued: false };
}

export interface ClaimBatchParams {
  tenantId: string;
  namespace: string;
  queueName: string;
  queueMode: QueueMode;
  taskType: TaskType;
  limit: number;
  leaseDurationMs: number;
  workerId: string;
}

/**
 * Claims a batch of PENDING tasks for a single taskType using FOR UPDATE SKIP LOCKED.
 * For claimed WORKFLOW_TURN tasks on live runs, drains unconsumed pending_signals into
 * workflow_events (SIGNAL_RECEIVED) BEFORE returning the turn so workers see them during replay.
 */
export async function claimTaskBatch(
  client: pg.PoolClient,
  params: ClaimBatchParams,
): Promise<ClaimedTask[]> {
  const claimed = await client.query<{
    id: string;
    tenant_id: string;
    namespace: string;
    queue_name: string;
    queue_mode: QueueMode;
    task_type: TaskType;
    run_id: string;
    scheduled_seq: number | null;
    command_id: string | null;
    activity_name: string | null;
    payload_json: EncodedPayload;
    fence_token: string;
    attempt: number;
    max_attempts: number;
    leased_until: Date;
    trace_context: TraceContext | null;
  }>(
    `WITH candidates AS (
       SELECT id
       FROM chronograph.task_queue
       WHERE tenant_id = $1
         AND namespace = $2
         AND queue_name = $3
         AND queue_mode = $4
         AND task_type = $5
         AND status = 'PENDING'
         AND available_at <= now()
       ORDER BY available_at ASC, id ASC
       LIMIT $6
       FOR UPDATE SKIP LOCKED
     )
     UPDATE chronograph.task_queue t
     SET status = 'LEASED',
         lease_owner = $7,
         leased_until = now() + ($8 || ' milliseconds')::interval,
         fence_token = t.fence_token + 1,
         attempt = t.attempt + 1
     FROM candidates
     WHERE t.id = candidates.id
     RETURNING t.id, t.tenant_id, t.namespace, t.queue_name, t.queue_mode, t.task_type,
               t.run_id, t.scheduled_seq, t.command_id, t.activity_name, t.payload_json,
               t.fence_token, t.attempt, t.max_attempts, t.leased_until, t.trace_context`,
    [
      params.tenantId,
      params.namespace,
      params.queueName,
      params.queueMode,
      params.taskType,
      params.limit,
      params.workerId,
      String(params.leaseDurationMs),
    ],
  );

  if (claimed.rows.length === 0) return [];

  // Load run metadata in sorted run_id order
  const uniqueRunIds = [...new Set(claimed.rows.map((r) => r.run_id))].sort();
  const runsRes = await client.query<{
    id: string;
    workflow_id: string;
    workflow_name: string;
    namespace: string;
    is_shadow: boolean;
    mock_overrides_json: MockOverridesMap;
    last_seq: number;
  }>(
    `SELECT id, workflow_id, workflow_name, namespace, is_shadow, mock_overrides_json, last_seq
     FROM chronograph.workflow_runs
     WHERE id = ANY($1::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [uniqueRunIds],
  );
  const runMap = new Map(runsRes.rows.map((r) => [r.id, r]));

  // Drain pending_signals for live WORKFLOW_TURN tasks BEFORE worker replay
  if (params.taskType === "WORKFLOW_TURN") {
    for (const run of runsRes.rows) {
      if (run.is_shadow) continue;
      const sigRes = await client.query<{
        id: string;
        signal_name: string;
        idempotency_key: string;
        payload_json: EncodedPayload;
        trace_context: TraceContext | null;
      }>(
        `SELECT id, signal_name, idempotency_key, payload_json, trace_context
         FROM chronograph.pending_signals
         WHERE tenant_id = $1
           AND namespace = $2
           AND workflow_id = $3
           AND consumed_at IS NULL
         ORDER BY id ASC
         FOR UPDATE`,
        [params.tenantId, run.namespace, run.workflow_id],
      );

      if (sigRes.rows.length > 0) {
        let seq = run.last_seq;
        for (const sig of sigRes.rows) {
          seq += 1;
          await appendWorkflowEvent(client, {
            runId: run.id,
            seq,
            tenantId: params.tenantId,
            eventType: "SIGNAL_RECEIVED",
            payload: {
              signalName: sig.signal_name,
              idempotencyKey: sig.idempotency_key,
              payload: sig.payload_json,
            },
            traceContext: sig.trace_context,
          });
        }
        await client.query(
          `UPDATE chronograph.pending_signals
           SET consumed_at = now()
           WHERE id = ANY($1::bigint[])`,
          [sigRes.rows.map((s) => s.id)],
        );
        await client.query(
          `UPDATE chronograph.workflow_runs
           SET last_seq = $2
           WHERE id = $1`,
          [run.id, seq],
        );
        run.last_seq = seq;
      }
    }
  }

  return claimed.rows.map((row) => {
    const run = runMap.get(row.run_id)!;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      namespace: row.namespace,
      queueName: row.queue_name,
      queueMode: row.queue_mode,
      taskType: row.task_type,
      runId: row.run_id,
      workflowName: run.workflow_name,
      isShadow: run.is_shadow,
      mockOverrides: run.mock_overrides_json ?? {},
      scheduledSeq: row.scheduled_seq,
      commandId: row.command_id,
      activityName: row.activity_name,
      payload: row.payload_json,
      fenceToken: row.fence_token,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      leasedUntil: row.leased_until.toISOString(),
      lastSeq: run.last_seq,
      traceContext: row.trace_context,
    };
  });
}

export async function heartbeatTask(
  client: pg.PoolClient,
  opts: { taskId: string; fenceToken: string; leaseDurationMs: number },
): Promise<{ ok: boolean; cancelled: boolean; leasedUntil?: string }> {
  const res = await client.query<{ cancel_requested: boolean; leased_until: Date }>(
    `UPDATE chronograph.task_queue
     SET leased_until = now() + ($3 || ' milliseconds')::interval
     WHERE id = $1
       AND fence_token = $2
       AND status = 'LEASED'
     RETURNING cancel_requested, leased_until`,
    [opts.taskId, opts.fenceToken, String(opts.leaseDurationMs)],
  );
  const row = res.rows[0];
  if (!row) return { ok: false, cancelled: false };
  return { ok: true, cancelled: row.cancel_requested, leasedUntil: row.leased_until.toISOString() };
}

export async function releaseTask(
  client: pg.PoolClient,
  opts: { taskId: string; fenceToken: string },
): Promise<{ released: boolean; wakeup?: WakeupHint }> {
  const res = await client.query<{
    tenant_id: string;
    queue_name: string;
    queue_mode: QueueMode;
    task_type: TaskType;
  }>(
    `UPDATE chronograph.task_queue
     SET status = 'PENDING',
         lease_owner = NULL,
         leased_until = NULL,
         attempt = GREATEST(0, attempt - 1)
     WHERE id = $1
       AND fence_token = $2
       AND status = 'LEASED'
     RETURNING tenant_id, queue_name, queue_mode, task_type`,
    [opts.taskId, opts.fenceToken],
  );
  const row = res.rows[0];
  if (!row) return { released: false };
  return {
    released: true,
    wakeup: {
      tenantId: row.tenant_id,
      queueName: row.queue_name,
      queueMode: row.queue_mode,
      taskType: row.task_type,
    },
  };
}

/**
 * Completes an ACTIVITY task following global lock order:
 * 1. workflow_runs -> 5. task_queue (delete immediately) -> 6. workflow_events.
 */
export async function completeActivityTask(
  client: pg.PoolClient,
  taskId: string,
  req: CompleteActivityRequest,
): Promise<{ ok: boolean; conflict?: "FENCE_MISMATCH"; wakeups: WakeupHint[]; runId?: string; lastSeq?: number }> {
  // Unlocked lookup of run_id first so we lock workflow_runs (#1) before task_queue (#5)
  const taskMeta = await client.query<{ run_id: string }>(
    "SELECT run_id FROM chronograph.task_queue WHERE id = $1",
    [taskId],
  );
  const runId = taskMeta.rows[0]?.run_id;
  if (!runId) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // 1. Lock workflow_runs
  const runRes = await client.query<{
    id: string;
    tenant_id: string;
    namespace: string;
    queue_name: string;
    is_shadow: boolean;
    status: string;
    last_seq: number;
  }>(
    `SELECT id, tenant_id, namespace, queue_name, is_shadow, status, last_seq
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [runId],
  );
  const run = runRes.rows[0];
  if (!run) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // 5. Delete task_queue row guarded by fence_token
  const delRes = await client.query<{
    scheduled_seq: number | null;
    command_id: string | null;
    activity_name: string | null;
    trace_context: TraceContext | null;
  }>(
    `DELETE FROM chronograph.task_queue
     WHERE id = $1
       AND run_id = $2
       AND task_type = 'ACTIVITY'
       AND fence_token = $3
       AND status = 'LEASED'
     RETURNING scheduled_seq, command_id, activity_name, trace_context`,
    [taskId, run.id, req.fenceToken],
  );
  const task = delRes.rows[0];
  if (!task) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // 6. Append ACTIVITY_COMPLETED + coalesce WORKFLOW_TURN
  const nextSeq = run.last_seq + 1;
  await appendWorkflowEvent(client, {
    runId: run.id,
    seq: nextSeq,
    tenantId: run.tenant_id,
    eventType: "ACTIVITY_COMPLETED",
    commandId: task.command_id,
    scheduledSeq: task.scheduled_seq,
    workerBuildId: req.workerBuildId,
    payload: {
      activityName: task.activity_name ?? "unknown",
      output: req.output,
    },
    traceContext: req.traceContext ?? task.trace_context,
  });

  await client.query(
    `UPDATE chronograph.workflow_runs
     SET last_seq = $2
     WHERE id = $1`,
    [run.id, nextSeq],
  );

  const wakeups: WakeupHint[] = [];
  if (run.status === "RUNNING" || run.status === "SUSPENDED") {
    const { enqueued } = await enqueueCoalescedWorkflowTurn(client, {
      id: run.id,
      tenantId: run.tenant_id,
      namespace: run.namespace,
      queueName: run.queue_name,
      isShadow: run.is_shadow,
      traceContext: req.traceContext ?? task.trace_context,
    });
    if (enqueued) {
      wakeups.push({
        tenantId: run.tenant_id,
        queueName: run.queue_name,
        queueMode: run.is_shadow ? "shadow" : "live",
        taskType: "WORKFLOW_TURN",
      });
    }
  }

  return { ok: true, wakeups, runId: run.id, lastSeq: nextSeq };
}

/**
 * Completes a WORKFLOW_TURN task following global lock order and segmented commit rules:
 * - Non-terminal (SUSPEND): fenced on fence_token only; appends commands at current last_seq+1
 *   and atomically re-enqueues a WORKFLOW_TURN if has_pending_events or unconsumed signals exist.
 * - Terminal (COMPLETE, FAIL, CONTINUE_AS_NEW) & RACE_RESOLVED: additionally verifies
 *   expected_last_seq == workflow_runs.last_seq AND zero unconsumed live pending_signals,
 *   returning 409 Conflict (while keeping/re-enqueueing a fresh turn) so no signals are dropped.
 */
export async function completeWorkflowTurn(
  client: pg.PoolClient,
  taskId: string,
  req: CompleteTurnRequest,
): Promise<{
  ok: boolean;
  conflict?: "FENCE_MISMATCH" | "STALE_HISTORY";
  nextRunId?: string;
  runId?: string;
  lastSeq?: number;
  wakeups: WakeupHint[];
}> {
  const taskMeta = await client.query<{ run_id: string }>(
    "SELECT run_id FROM chronograph.task_queue WHERE id = $1",
    [taskId],
  );
  const runId = taskMeta.rows[0]?.run_id;
  if (!runId) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // 1. Lock workflow_runs
  const runRes = await client.query<{
    id: string;
    workflow_id: string;
    tenant_id: string;
    namespace: string;
    workflow_name: string;
    queue_name: string;
    is_shadow: boolean;
    status: string;
    last_seq: number;
    has_pending_events: boolean;
    trace_context: TraceContext | null;
  }>(
    `SELECT id, workflow_id, tenant_id, namespace, workflow_name, queue_name,
            is_shadow, status, last_seq, has_pending_events, trace_context
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [runId],
  );
  const run = runRes.rows[0];
  if (!run) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // Check unconsumed live pending_signals (lock order #4)
  let unconsumedSignals = 0;
  if (!run.is_shadow) {
    const sigCount = await client.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt
       FROM chronograph.pending_signals
       WHERE tenant_id = $1
         AND namespace = $2
         AND workflow_id = $3
         AND consumed_at IS NULL`,
      [run.tenant_id, run.namespace, run.workflow_id],
    );
    unconsumedSignals = Number(sigCount.rows[0]?.cnt ?? "0");
  }

  // Delete leased WORKFLOW_TURN guarded by fence_token (#5)
  const delRes = await client.query<{ id: string; lease_owner: string | null; trace_context: TraceContext | null }>(
    `DELETE FROM chronograph.task_queue
     WHERE id = $1
       AND run_id = $2
       AND task_type = 'WORKFLOW_TURN'
       AND fence_token = $3
       AND status = 'LEASED'
     RETURNING id, lease_owner, trace_context`,
    [taskId, run.id, req.fenceToken],
  );
  const deletedTurn = delRes.rows[0];
  if (!deletedTurn) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  const traceCtx = req.traceContext ?? deletedTurn.trace_context ?? run.trace_context;
  const queueMode: QueueMode = run.is_shadow ? "shadow" : "live";
  const wakeups: WakeupHint[] = [];

  // Strict sequence & signal check on terminal outcomes and ctx.race resolutions
  const requiresStrictSeq =
    req.outcome === "COMPLETE" ||
    req.outcome === "FAIL" ||
    req.outcome === "CONTINUE_AS_NEW" ||
    req.hasRaceResolution;

  if (requiresStrictSeq && (run.last_seq !== req.expectedLastSeq || unconsumedSignals > 0)) {
    // Re-enqueue a fresh turn immediately so the worker replays with the new events/signals
    await enqueueCoalescedWorkflowTurn(client, {
      id: run.id,
      tenantId: run.tenant_id,
      namespace: run.namespace,
      queueName: run.queue_name,
      isShadow: run.is_shadow,
      traceContext: traceCtx,
    });
    wakeups.push({
      tenantId: run.tenant_id,
      queueName: run.queue_name,
      queueMode,
      taskType: "WORKFLOW_TURN",
    });
    return { ok: false, conflict: "STALE_HISTORY", wakeups };
  }

  // Handle QUARANTINE without writing to workflow_events
  if (req.outcome === "QUARANTINE") {
    await client.query(
      `UPDATE chronograph.workflow_runs
       SET status = 'QUARANTINED_NONDETERMINISM',
           quarantine_diff_json = $2::jsonb,
           has_pending_events = false,
           updated_at = now()
       WHERE id = $1`,
      [run.id, JSON.stringify(req.quarantineDiff ?? {})],
    );
    return { ok: true, wakeups };
  }

  let seq = run.last_seq;
  const append = async (
    eventType: Parameters<typeof appendWorkflowEvent>[1]["eventType"],
    payload: unknown,
    opts?: { commandId?: string | null; scheduledSeq?: number | null },
  ): Promise<number> => {
    seq += 1;
    await appendWorkflowEvent(client, {
      runId: run.id,
      seq,
      tenantId: run.tenant_id,
      eventType,
      commandId: opts?.commandId ?? null,
      scheduledSeq: opts?.scheduledSeq ?? null,
      workerBuildId: req.workerBuildId,
      payload,
      traceContext: traceCtx,
    });
    return seq;
  };

  // Turn boundary start
  await append("WORKFLOW_TURN_STARTED", {
    turnTaskId: taskId,
    workerId: deletedTurn.lease_owner ?? "unknown",
  });

  // Process buffered commands
  for (const cmd of req.commands) {
    switch (cmd.type) {
      case "SCHEDULE_ACTIVITY": {
        const activityQueue = cmd.queueName ?? run.queue_name;
        const scheduledSeq = await append(
          "ACTIVITY_SCHEDULED",
          {
            activityName: cmd.activityName,
            queueName: activityQueue,
            input: cmd.input,
            maxAttempts: cmd.maxAttempts,
            timeoutMs: cmd.timeoutMs,
          },
          { commandId: cmd.commandId },
        );
        await client.query(
          `INSERT INTO chronograph.task_queue (
             tenant_id, namespace, queue_name, queue_mode, task_type,
             run_id, scheduled_seq, command_id, activity_name, payload_json,
             status, max_attempts, trace_context
           ) VALUES ($1, $2, $3, $4, 'ACTIVITY', $5, $6, $7, $8, $9::jsonb, 'PENDING', $10, $11::jsonb)`,
          [
            run.tenant_id,
            run.namespace,
            activityQueue,
            queueMode,
            run.id,
            scheduledSeq,
            cmd.commandId,
            cmd.activityName,
            JSON.stringify(cmd.input),
            cmd.maxAttempts,
            traceCtx ? JSON.stringify(traceCtx) : null,
          ],
        );
        wakeups.push({
          tenantId: run.tenant_id,
          queueName: activityQueue,
          queueMode,
          taskType: "ACTIVITY",
        });
        break;
      }

      case "START_TIMER": {
        const scheduledSeq = await append(
          "TIMER_STARTED",
          { timerKey: cmd.timerKey, kind: cmd.kind, fireAt: cmd.fireAt },
          { commandId: cmd.commandId },
        );
        await client.query(
          `INSERT INTO chronograph.timers (
             tenant_id, run_id, scheduled_seq, command_id, kind, fire_at, trace_context
           ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb)`,
          [
            run.tenant_id,
            run.id,
            scheduledSeq,
            cmd.commandId,
            cmd.kind,
            cmd.fireAt,
            traceCtx ? JSON.stringify(traceCtx) : null,
          ],
        );
        break;
      }

      case "CANCEL_TIMER": {
        await client.query(
          `UPDATE chronograph.timers
           SET canceled_at = now()
           WHERE run_id = $1 AND scheduled_seq = $2 AND fired_at IS NULL AND canceled_at IS NULL`,
          [run.id, cmd.scheduledSeq],
        );
        await append(
          "TIMER_CANCELED",
          { timerKey: cmd.timerKey, reason: cmd.reason },
          { commandId: cmd.commandId, scheduledSeq: cmd.scheduledSeq },
        );
        break;
      }

      case "CANCEL_ACTIVITY": {
        await client.query(
          `DELETE FROM chronograph.task_queue
           WHERE run_id = $1 AND scheduled_seq = $2 AND status = 'PENDING'`,
          [run.id, cmd.scheduledSeq],
        );
        await client.query(
          `UPDATE chronograph.task_queue
           SET cancel_requested = true
           WHERE run_id = $1 AND scheduled_seq = $2 AND status = 'LEASED'`,
          [run.id, cmd.scheduledSeq],
        );
        await append(
          "ACTIVITY_CANCEL_REQUESTED",
          { activityName: cmd.activityName, reason: cmd.reason },
          { commandId: cmd.commandId, scheduledSeq: cmd.scheduledSeq },
        );
        break;
      }

      case "REQUEST_APPROVAL": {
        const digest = canonicalJsonDigest(cmd.payload);
        const approvalInsert = await client.query<{ id: string }>(
          `INSERT INTO chronograph.approval_requests (
             tenant_id, run_id, scheduled_seq, command_id, is_shadow,
             required_role, require_passkey, payload_json, payload_digest,
             status, expires_at, trace_context
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'PENDING', $10::timestamptz, $11::jsonb)
           RETURNING id`,
          [
            run.tenant_id,
            run.id,
            seq + 1,
            cmd.commandId,
            run.is_shadow,
            cmd.requiredRole,
            cmd.requirePasskey,
            JSON.stringify(cmd.payload),
            digest,
            cmd.expiresAt,
            traceCtx ? JSON.stringify(traceCtx) : null,
          ],
        );
        const approvalId = approvalInsert.rows[0]!.id;
        const scheduledSeq = await append(
          "APPROVAL_REQUESTED",
          {
            approvalId,
            approvalKey: cmd.approvalKey,
            requiredRole: cmd.requiredRole,
            requirePasskey: cmd.requirePasskey,
            payload: cmd.payload,
            expiresAt: cmd.expiresAt,
          },
          { commandId: cmd.commandId },
        );
        if (cmd.expiresAt) {
          await client.query(
            `INSERT INTO chronograph.timers (
               tenant_id, run_id, scheduled_seq, command_id, kind, fire_at, trace_context
             ) VALUES ($1, $2, $3, $4, 'APPROVAL_TIMEOUT', $5::timestamptz, $6::jsonb)`,
            [
              run.tenant_id,
              run.id,
              scheduledSeq,
              cmd.commandId,
              cmd.expiresAt,
              traceCtx ? JSON.stringify(traceCtx) : null,
            ],
          );
        }
        break;
      }

      case "RECORD_CLOCK":
        await append(
          "CLOCK_RECORDED",
          { isoTimestamp: cmd.isoTimestamp, epochMs: cmd.epochMs },
          { commandId: cmd.commandId },
        );
        break;

      case "RECORD_UUID":
        await append("UUID_RECORDED", { uuid: cmd.uuid }, { commandId: cmd.commandId });
        break;

      case "RECORD_PATCH":
        await append(
          "PATCH_MARKER",
          { patchId: cmd.patchId, branchPath: cmd.branchPath },
          { commandId: cmd.commandId },
        );
        break;

      case "RESOLVE_RACE":
        await append(
          "RACE_RESOLVED",
          { raceId: cmd.raceId, winnerBranchKey: cmd.winnerBranchKey },
          { commandId: cmd.commandId },
        );
        break;
    }
  }

  let nextRunId: string | undefined;

  if (req.outcome === "COMPLETE") {
    await append("WORKFLOW_COMPLETED", { output: req.output ?? { v: 1, encoding: "superjson", data: null } });
    await append("WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });
    await client.query(
      `UPDATE chronograph.workflow_runs
       SET status = 'COMPLETED',
           last_seq = $2,
           has_pending_events = false,
           output_json = $3::jsonb,
           updated_at = now(),
           completed_at = now()
       WHERE id = $1`,
      [run.id, seq, JSON.stringify(req.output ?? null)],
    );
  } else if (req.outcome === "FAIL") {
    await append("WORKFLOW_FAILED", { error: req.error });
    await append("WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });
    await client.query(
      `UPDATE chronograph.workflow_runs
       SET status = 'FAILED',
           last_seq = $2,
           has_pending_events = false,
           error_json = $3::jsonb,
           updated_at = now(),
           completed_at = now()
       WHERE id = $1`,
      [run.id, seq, JSON.stringify(req.error ?? null)],
    );
  } else if (req.outcome === "CONTINUE_AS_NEW") {
    const nextInput = req.nextInput ?? { v: 1, encoding: "superjson", data: null };
    // Transition current run FIRST so partial unique index uq_runs_active_workflow_id frees workflow_id
    await client.query(
      `UPDATE chronograph.workflow_runs
       SET status = 'CONTINUED_AS_NEW',
           has_pending_events = false,
           updated_at = now(),
           completed_at = now()
       WHERE id = $1`,
      [run.id],
    );

    const newRunRes = await client.query<{ id: string }>(
      `INSERT INTO chronograph.workflow_runs (
         workflow_id, tenant_id, namespace, workflow_name, queue_name,
         status, is_shadow, continued_from_run_id, last_seq, input_json, trace_context
       ) VALUES ($1, $2, $3, $4, $5, 'RUNNING', $6, $7, 1, $8::jsonb, $9::jsonb)
       RETURNING id`,
      [
        run.workflow_id,
        run.tenant_id,
        run.namespace,
        run.workflow_name,
        run.queue_name,
        run.is_shadow,
        run.id,
        JSON.stringify(nextInput),
        traceCtx ? JSON.stringify(traceCtx) : null,
      ],
    );
    nextRunId = newRunRes.rows[0]!.id;

    await client.query(
      `INSERT INTO chronograph.run_fork_segments (run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq)
       VALUES ($1, 0, $2, $1, 1, 2147483647)`,
      [nextRunId, run.tenant_id],
    );

    await appendWorkflowEvent(client, {
      runId: nextRunId,
      seq: 1,
      tenantId: run.tenant_id,
      eventType: "WORKFLOW_STARTED",
      workerBuildId: req.workerBuildId,
      payload: {
        workflowName: run.workflow_name,
        workflowId: run.workflow_id,
        queueName: run.queue_name,
        input: nextInput,
      },
      traceContext: traceCtx,
    });

    await append("WORKFLOW_CONTINUED_AS_NEW", { nextRunId, nextInput });
    await append("WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });

    await client.query(
      `UPDATE chronograph.workflow_runs
       SET last_seq = $2,
           continued_to_run_id = $3
       WHERE id = $1`,
      [run.id, seq, nextRunId],
    );

    await client.query(
      `INSERT INTO chronograph.task_queue (
         tenant_id, namespace, queue_name, queue_mode, task_type,
         run_id, payload_json, status, trace_context
       ) VALUES ($1, $2, $3, $4, 'WORKFLOW_TURN', $5, '{}'::jsonb, 'PENDING', $6::jsonb)`,
      [
        run.tenant_id,
        run.namespace,
        run.queue_name,
        queueMode,
        nextRunId,
        traceCtx ? JSON.stringify(traceCtx) : null,
      ],
    );
    wakeups.push({
      tenantId: run.tenant_id,
      queueName: run.queue_name,
      queueMode,
      taskType: "WORKFLOW_TURN",
    });
  } else {
    // SUSPEND (non-terminal)
    await append("WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });
    const nextStatus = run.has_pending_events || unconsumedSignals > 0 ? "RUNNING" : "SUSPENDED";
    const statusChanged = nextStatus !== run.status;

    await client.query(
      statusChanged
        ? `UPDATE chronograph.workflow_runs
           SET status = $2, last_seq = $3, has_pending_events = false, updated_at = now()
           WHERE id = $1`
        : `UPDATE chronograph.workflow_runs
           SET last_seq = $2, has_pending_events = false
           WHERE id = $1`,
      statusChanged ? [run.id, nextStatus, seq] : [run.id, seq],
    );

    if (run.has_pending_events || unconsumedSignals > 0) {
      await enqueueCoalescedWorkflowTurn(client, {
        id: run.id,
        tenantId: run.tenant_id,
        namespace: run.namespace,
        queueName: run.queue_name,
        isShadow: run.is_shadow,
        traceContext: traceCtx,
      });
      wakeups.push({
        tenantId: run.tenant_id,
        queueName: run.queue_name,
        queueMode,
        taskType: "WORKFLOW_TURN",
      });
    }
  }

  return {
    ok: true,
    ...(nextRunId !== undefined ? { nextRunId } : {}),
    runId: run.id,
    lastSeq: seq,
    wakeups,
  };
}

export function computeRetryBackoffMs(attempt: number): number {
  const base = Math.min(60_000, 500 * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.max(100, Math.floor(Math.random() * base));
}

export async function failTask(
  client: pg.PoolClient,
  taskId: string,
  req: FailTaskRequest,
): Promise<{ ok: boolean; deadLettered: boolean; wakeups: WakeupHint[] }> {
  const taskMeta = await client.query<{ run_id: string }>(
    "SELECT run_id FROM chronograph.task_queue WHERE id = $1",
    [taskId],
  );
  const runId = taskMeta.rows[0]?.run_id;
  if (!runId) return { ok: false, deadLettered: false, wakeups: [] };

  // 1. Lock workflow_runs
  const runRes = await client.query<{
    id: string;
    tenant_id: string;
    namespace: string;
    queue_name: string;
    is_shadow: boolean;
    last_seq: number;
  }>(
    `SELECT id, tenant_id, namespace, queue_name, is_shadow, last_seq
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [runId],
  );
  const run = runRes.rows[0];
  if (!run) return { ok: false, deadLettered: false, wakeups: [] };

  // 5. Lock task_queue row guarded by fence_token
  const taskRes = await client.query<{
    id: string;
    tenant_id: string;
    namespace: string;
    queue_name: string;
    queue_mode: QueueMode;
    task_type: TaskType;
    scheduled_seq: number | null;
    command_id: string | null;
    activity_name: string | null;
    payload_json: unknown;
    attempt: number;
    max_attempts: number;
    trace_context: TraceContext | null;
  }>(
    `SELECT id, tenant_id, namespace, queue_name, queue_mode, task_type,
            scheduled_seq, command_id, activity_name, payload_json,
            attempt, max_attempts, trace_context
     FROM chronograph.task_queue
     WHERE id = $1 AND fence_token = $2 AND status = 'LEASED'
     FOR UPDATE`,
    [taskId, req.fenceToken],
  );
  const task = taskRes.rows[0];
  if (!task) return { ok: false, deadLettered: false, wakeups: [] };

  const wakeups: WakeupHint[] = [];

  if (req.retryable && task.attempt < task.max_attempts) {
    const backoffMs = computeRetryBackoffMs(task.attempt);
    await client.query(
      `UPDATE chronograph.task_queue
       SET status = 'PENDING',
           lease_owner = NULL,
           leased_until = NULL,
           available_at = now() + ($2 || ' milliseconds')::interval,
           last_error = $3::jsonb
       WHERE id = $1`,
      [task.id, String(backoffMs), JSON.stringify(req.error)],
    );
    return { ok: true, deadLettered: false, wakeups };
  }

  // Exhausted or non-retryable -> delete from task_queue & archive in dead_letter_tasks
  await client.query("DELETE FROM chronograph.task_queue WHERE id = $1", [task.id]);
  await client.query(
    `INSERT INTO chronograph.dead_letter_tasks (
       original_task_id, tenant_id, namespace, queue_name, queue_mode, task_type,
       run_id, scheduled_seq, command_id, activity_name, payload_json,
       attempt, max_attempts, last_error, failure_reason, trace_context
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14::jsonb,$15,$16::jsonb)`,
    [
      task.id,
      task.tenant_id,
      task.namespace,
      task.queue_name,
      task.queue_mode,
      task.task_type,
      run.id,
      task.scheduled_seq,
      task.command_id,
      task.activity_name,
      JSON.stringify(task.payload_json),
      task.attempt,
      task.max_attempts,
      JSON.stringify(req.error),
      req.retryable ? "MAX_ATTEMPTS_EXHAUSTED" : "NON_RETRYABLE_ERROR",
      task.trace_context ? JSON.stringify(task.trace_context) : null,
    ],
  );

  const nextSeq = run.last_seq + 1;
  if (task.task_type === "ACTIVITY") {
    await appendWorkflowEvent(client, {
      runId: run.id,
      seq: nextSeq,
      tenantId: run.tenant_id,
      eventType: "ACTIVITY_FAILED",
      commandId: task.command_id,
      scheduledSeq: task.scheduled_seq,
      workerBuildId: req.workerBuildId,
      payload: {
        activityName: task.activity_name ?? "unknown",
        error: req.error,
      },
      traceContext: task.trace_context,
    });
    await client.query("UPDATE chronograph.workflow_runs SET last_seq = $2 WHERE id = $1", [
      run.id,
      nextSeq,
    ]);
    const { enqueued } = await enqueueCoalescedWorkflowTurn(client, {
      id: run.id,
      tenantId: run.tenant_id,
      namespace: run.namespace,
      queueName: run.queue_name,
      isShadow: run.is_shadow,
      traceContext: task.trace_context,
    });
    if (enqueued) {
      wakeups.push({
        tenantId: run.tenant_id,
        queueName: run.queue_name,
        queueMode: run.is_shadow ? "shadow" : "live",
        taskType: "WORKFLOW_TURN",
      });
    }
  } else {
    // Exhausted WORKFLOW_TURN transitions the run to FAILED instead of wedging RUNNING
    await appendWorkflowEvent(client, {
      runId: run.id,
      seq: nextSeq,
      tenantId: run.tenant_id,
      eventType: "WORKFLOW_FAILED",
      workerBuildId: req.workerBuildId,
      payload: { error: req.error },
      traceContext: task.trace_context,
    });
    await client.query(
      `UPDATE chronograph.workflow_runs
       SET status = 'FAILED',
           last_seq = $2,
           has_pending_events = false,
           error_json = $3::jsonb,
           updated_at = now(),
           completed_at = now()
       WHERE id = $1`,
      [run.id, nextSeq, JSON.stringify(req.error)],
    );
  }

  return { ok: true, deadLettered: true, wakeups };
}
