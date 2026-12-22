import type pg from "pg";
import {
  canonicalJsonDigest,
  MAX_OPEN_SEQ,
  type ClaimedTask,
  type CompleteActivityRequest,
  type CompleteTurnRequest,
  type EncodedPayload,
  type FailTaskRequest,
  type MockOverridesMap,
  type QueueMode,
  type SerializedErrorEnvelope,
  type TaskType,
  type TraceContext,
  type WorkflowCommand,
  type WorkflowRunStatus,
} from "@chronograph/protocol";
import { appendWorkflowEvent } from "./events.js";

export function toQueueMode(isShadow: boolean): QueueMode {
  return isShadow ? "shadow" : "live";
}

export function isRunnableStatus(status: WorkflowRunStatus): boolean {
  return status === "RUNNING" || status === "SUSPENDED";
}

export interface TurnRunRef {
  id: string;
  tenantId: string;
  namespace: string;
  queueName: string;
  isShadow: boolean;
  traceContext?: TraceContext | null;
}

export function toTurnRunRef(
  run: {
    id: string;
    tenant_id: string;
    namespace: string;
    queue_name: string;
    is_shadow: boolean;
  },
  traceContext?: TraceContext | null,
): TurnRunRef {
  return {
    id: run.id,
    tenantId: run.tenant_id,
    namespace: run.namespace,
    queueName: run.queue_name,
    isShadow: run.is_shadow,
    traceContext: traceContext ?? null,
  };
}

/**
 * Cancels all open approvals (#2), unfired timers (#3), and pending/leased tasks (#5)
 * for a run transitioning to a terminal state, strictly preserving global lock order.
 */
export async function cleanupOpenRunResources(
  client: pg.PoolClient,
  runId: string,
  reason: string,
  opts?: { skipTaskId?: string },
): Promise<void> {
  // 2. approval_requests
  await client.query(
    `UPDATE chronograph.approval_requests
     SET status = 'EXPIRED', decided_at = now(), decision_reason = $2
     WHERE run_id = $1 AND status = 'PENDING'`,
    [runId, reason],
  );

  // 3. timers
  await client.query(
    `UPDATE chronograph.timers
     SET canceled_at = now()
     WHERE run_id = $1 AND fired_at IS NULL AND canceled_at IS NULL`,
    [runId],
  );

  // 5. task_queue: delete PENDING rows, flag LEASED rows with cancel_requested = true
  if (opts?.skipTaskId) {
    await client.query(
      `DELETE FROM chronograph.task_queue
       WHERE run_id = $1 AND status = 'PENDING' AND id <> $2`,
      [runId, opts.skipTaskId],
    );
    await client.query(
      `UPDATE chronograph.task_queue
       SET cancel_requested = true
       WHERE run_id = $1 AND status = 'LEASED' AND id <> $2`,
      [runId, opts.skipTaskId],
    );
  } else {
    await client.query(
      `DELETE FROM chronograph.task_queue
       WHERE run_id = $1 AND status = 'PENDING'`,
      [runId],
    );
    await client.query(
      `UPDATE chronograph.task_queue
       SET cancel_requested = true
       WHERE run_id = $1 AND status = 'LEASED'`,
      [runId],
    );
  }
}

async function lookupTaskScope(
  client: pg.PoolClient,
  taskId: string,
  scope?: WorkerScope,
): Promise<{ ok: true; runId: string } | { ok: false; conflict: "FENCE_MISMATCH" | "FORBIDDEN" }> {
  const taskMeta = await client.query<{
    run_id: string;
    namespace: string;
    queue_name: string;
    queue_mode: QueueMode;
  }>(
    "SELECT run_id, namespace, queue_name, queue_mode FROM chronograph.task_queue WHERE id = $1",
    [taskId],
  );
  const meta = taskMeta.rows[0];
  if (!meta) return { ok: false, conflict: "FENCE_MISMATCH" };
  if (
    scope &&
    (meta.namespace !== scope.namespace ||
      meta.queue_mode !== scope.queueMode ||
      !scope.allowedQueues.includes(meta.queue_name))
  ) {
    return { ok: false, conflict: "FORBIDDEN" };
  }
  return { ok: true, runId: meta.run_id };
}

export interface WakeupHint {
  tenantId: string;
  queueName: string;
  queueMode: QueueMode;
  taskType: TaskType;
  runId?: string;
}

export interface WorkerScope {
  namespace: string;
  allowedQueues: string[];
  queueMode: QueueMode;
}

export async function assertRunInWorkerScope(
  client: pg.PoolClient,
  runId: string,
  scope: WorkerScope,
): Promise<{ ok: true; workflowName: string; lastSeq: number } | { ok: false; reason: "NOT_FOUND" | "FORBIDDEN" }> {
  const res = await client.query<{
    namespace: string;
    queue_name: string;
    is_shadow: boolean;
    workflow_name: string;
    last_seq: number;
  }>(
    `SELECT namespace, queue_name, is_shadow, workflow_name, last_seq
     FROM chronograph.workflow_runs
     WHERE id = $1`,
    [runId],
  );
  const run = res.rows[0];
  if (!run) return { ok: false, reason: "NOT_FOUND" };
  const runMode: QueueMode = toQueueMode(run.is_shadow);
  if (
    run.namespace !== scope.namespace ||
    runMode !== scope.queueMode ||
    !scope.allowedQueues.includes(run.queue_name)
  ) {
    return { ok: false, reason: "FORBIDDEN" };
  }
  return { ok: true, workflowName: run.workflow_name, lastSeq: run.last_seq };
}

export async function countActiveLeasesByWorker(
  client: pg.PoolClient,
): Promise<Map<string, number>> {
  const res = await client.query<{ lease_owner: string; cnt: string }>(
    `SELECT lease_owner, count(*)::text AS cnt
     FROM chronograph.task_queue
     WHERE status = 'LEASED'
       AND lease_owner IS NOT NULL
       AND leased_until > now()
     GROUP BY lease_owner`,
  );
  const counts = new Map<string, number>();
  for (const row of res.rows) {
    counts.set(row.lease_owner, Number(row.cnt));
  }
  return counts;
}

export async function enqueueCoalescedWorkflowTurn(
  client: pg.PoolClient,
  run: TurnRunRef,
): Promise<{ enqueued: boolean }> {
  const queueMode: QueueMode = toQueueMode(run.isShadow);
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
 * Two-phase lock-order-safe task claim:
 *   Phase A: unlocked candidate peek on task_queue.
 *   Phase B: strictly acquires locks in global order:
 *     1. workflow_runs (ORDER BY id ASC FOR UPDATE SKIP LOCKED)
 *     4. pending_signals (FOR UPDATE, for live WORKFLOW_TURN tasks)
 *     5. task_queue (FOR UPDATE SKIP LOCKED -> LEASED)
 *     6. workflow_events (SIGNAL_RECEIVED append for claimed runs)
 * Retries up to 3 times if concurrent workers race on the same peeked candidates.
 */
export async function claimTaskBatch(
  client: pg.PoolClient,
  params: ClaimBatchParams,
): Promise<ClaimedTask[]> {
  const peekLimit = Math.max(params.limit * 4, 32);

  for (let attempt = 0; attempt < 3; attempt++) {
    // Phase A: unlocked peek
    const peekRes = await client.query<{ id: string; run_id: string }>(
      `SELECT id, run_id
       FROM chronograph.task_queue
       WHERE tenant_id = $1
         AND namespace = $2
         AND queue_name = $3
         AND queue_mode = $4
         AND task_type = $5
         AND status = 'PENDING'
         AND cancel_requested = false
         AND available_at <= now()
       ORDER BY available_at ASC, id ASC
       LIMIT $6`,
      [
        params.tenantId,
        params.namespace,
        params.queueName,
        params.queueMode,
        params.taskType,
        peekLimit,
      ],
    );
    if (peekRes.rows.length === 0) return [];

    const candidateTaskIds = peekRes.rows.map((r) => r.id);
    const distinctRunIds = [...new Set(peekRes.rows.map((r) => r.run_id))].sort();

    // 1. Lock workflow_runs FIRST in ascending ID order with SKIP LOCKED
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
         AND status IN ('RUNNING', 'SUSPENDED')
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED`,
      [distinctRunIds],
    );
    if (runsRes.rows.length === 0) continue;

    const runMap = new Map(runsRes.rows.map((r) => [r.id, r]));
    const lockedRunIds = [...runMap.keys()];

    // 4. Lock pending_signals BEFORE task_queue for live WORKFLOW_TURN tasks
    const pendingSignalsByRun = new Map<
      string,
      Array<{
        id: string;
        signal_name: string;
        idempotency_key: string;
        payload_json: EncodedPayload;
        trace_context: TraceContext | null;
      }>
    >();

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
          pendingSignalsByRun.set(run.id, sigRes.rows);
        }
      }
    }

    // 5. Lock & transition candidate task_queue rows for the locked runs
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
      timeout_ms: number | null;
      leased_until: Date;
      available_at: Date;
      server_now: Date;
      trace_context: TraceContext | null;
    }>(
      `WITH candidates AS (
         SELECT id
         FROM chronograph.task_queue
         WHERE id = ANY($1::bigint[])
           AND run_id = ANY($2::uuid[])
           AND status = 'PENDING'
           AND cancel_requested = false
           AND available_at <= now()
         ORDER BY available_at ASC, id ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       UPDATE chronograph.task_queue t
       SET status = 'LEASED',
           lease_owner = $4,
           leased_until = now() + ($5 || ' milliseconds')::interval,
           fence_token = t.fence_token + 1,
           attempt = t.attempt + 1
       FROM candidates
       WHERE t.id = candidates.id
       RETURNING t.id, t.tenant_id, t.namespace, t.queue_name, t.queue_mode, t.task_type,
                 t.run_id, t.scheduled_seq, t.command_id, t.activity_name, t.payload_json,
                 t.fence_token, t.attempt, t.max_attempts, t.timeout_ms, t.leased_until, t.available_at,
                 now() AS server_now, t.trace_context`,
      [
        candidateTaskIds,
        lockedRunIds,
        params.limit,
        params.workerId,
        String(params.leaseDurationMs),
      ],
    );

    if (claimed.rows.length === 0) continue;

    // 6. Drain locked pending_signals into workflow_events for claimed live WORKFLOW_TURN runs
    if (params.taskType === "WORKFLOW_TURN") {
      const claimedRunIds = new Set(claimed.rows.map((r) => r.run_id));
      for (const runId of claimedRunIds) {
        const sigs = pendingSignalsByRun.get(runId);
        if (!sigs || sigs.length === 0) continue;
        const run = runMap.get(runId)!;
        let seq = run.last_seq;
        for (const sig of sigs) {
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
          [sigs.map((s) => s.id)],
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

    // For shadow ACTIVITY tasks, compute run-wide per-activity invocation index across stitched CoW history
    const shadowInvIndexByTaskId = new Map<string, number>();
    if (params.taskType === "ACTIVITY") {
      for (const row of claimed.rows) {
        const run = runMap.get(row.run_id)!;
        if (run.is_shadow && row.activity_name && row.scheduled_seq !== null) {
          const cntRes = await client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt
             FROM chronograph.run_fork_segments seg
             JOIN chronograph.workflow_events e
               ON e.run_id = seg.source_run_id
              AND e.seq BETWEEN seg.from_seq AND seg.to_seq
             WHERE seg.run_id = $1
               AND e.event_type = 'ACTIVITY_SCHEDULED'
               AND e.payload_json->>'activityName' = $2
               AND e.seq < $3`,
            [row.run_id, row.activity_name, row.scheduled_seq],
          );
          shadowInvIndexByTaskId.set(row.id, Number(cntRes.rows[0]?.cnt ?? "0"));
        }
      }
    }

    return claimed.rows.map((row) => {
      const run = runMap.get(row.run_id)!;
      const activityInvocationIndex = shadowInvIndexByTaskId.get(row.id);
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
        ...(row.timeout_ms !== null ? { timeoutMs: row.timeout_ms } : {}),
        ...(activityInvocationIndex !== undefined ? { activityInvocationIndex } : {}),
        leasedUntil: row.leased_until.toISOString(),
        lastSeq: run.last_seq,
        scheduledAt: row.available_at.toISOString(),
        serverNow: row.server_now.toISOString(),
        traceContext: row.trace_context,
      };
    });
  }

  return [];
}

export async function heartbeatTask(
  client: pg.PoolClient,
  opts: { taskId: string; fenceToken: string; leaseDurationMs: number; scope?: WorkerScope },
): Promise<{ ok: boolean; cancelled: boolean; leasedUntil?: string }> {
  const scopeClause = opts.scope
    ? " AND namespace = $4 AND queue_name = ANY($5::text[]) AND queue_mode = $6"
    : "";
  const params: unknown[] = [opts.taskId, opts.fenceToken, String(opts.leaseDurationMs)];
  if (opts.scope) {
    params.push(opts.scope.namespace, opts.scope.allowedQueues, opts.scope.queueMode);
  }
  const res = await client.query<{ cancel_requested: boolean; leased_until: Date }>(
    `UPDATE chronograph.task_queue
     SET leased_until = now() + ($3 || ' milliseconds')::interval
     WHERE id = $1
       AND fence_token = $2
       AND status = 'LEASED'${scopeClause}
     RETURNING cancel_requested, leased_until`,
    params,
  );
  const row = res.rows[0];
  if (!row) return { ok: false, cancelled: false };
  return { ok: true, cancelled: row.cancel_requested, leasedUntil: row.leased_until.toISOString() };
}

export async function releaseTask(
  client: pg.PoolClient,
  opts: { taskId: string; fenceToken: string; scope?: WorkerScope },
): Promise<{ released: boolean; wakeup?: WakeupHint }> {
  const scopeClause = opts.scope
    ? " AND namespace = $3 AND queue_name = ANY($4::text[]) AND queue_mode = $5"
    : "";
  const params: unknown[] = [opts.taskId, opts.fenceToken];
  if (opts.scope) {
    params.push(opts.scope.namespace, opts.scope.allowedQueues, opts.scope.queueMode);
  }
  const res = await client.query<{
    tenant_id: string;
    queue_name: string;
    queue_mode: QueueMode;
    task_type: TaskType;
    run_id: string;
  }>(
    `UPDATE chronograph.task_queue
     SET status = 'PENDING',
         lease_owner = NULL,
         leased_until = NULL,
         attempt = GREATEST(0, attempt - 1)
     WHERE id = $1
       AND fence_token = $2
       AND status = 'LEASED'${scopeClause}
     RETURNING tenant_id, queue_name, queue_mode, task_type, run_id`,
    params,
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
      runId: row.run_id,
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
  scope?: WorkerScope,
): Promise<{
  ok: boolean;
  conflict?: "FENCE_MISMATCH" | "FORBIDDEN" | "RUN_NOT_RUNNABLE";
  wakeups: WakeupHint[];
  runId?: string;
  workflowName?: string;
  lastSeq?: number;
}> {
  const checked = await lookupTaskScope(client, taskId, scope);
  if (!checked.ok) return { ok: false, conflict: checked.conflict, wakeups: [] };

  // 1. Lock workflow_runs
  const runRes = await client.query<{
    id: string;
    tenant_id: string;
    namespace: string;
    workflow_name: string;
    queue_name: string;
    is_shadow: boolean;
    status: WorkflowRunStatus;
    last_seq: number;
  }>(
    `SELECT id, tenant_id, namespace, workflow_name, queue_name, is_shadow, status, last_seq
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [checked.runId],
  );
  const run = runRes.rows[0];
  if (!run) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // Never append ACTIVITY_COMPLETED to terminal or quarantined runs; retire the stale activity task cleanly
  if (!isRunnableStatus(run.status)) {
    await client.query(
      `DELETE FROM chronograph.task_queue
       WHERE id = $1 AND run_id = $2 AND task_type = 'ACTIVITY' AND fence_token = $3`,
      [taskId, run.id, req.fenceToken],
    );
    return { ok: false, conflict: "RUN_NOT_RUNNABLE", wakeups: [], runId: run.id, workflowName: run.workflow_name };
  }

  // 5. Delete leased ACTIVITY task guarded by fence_token, then coalesce WORKFLOW_TURN (#5 before #6)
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

  const wakeups: WakeupHint[] = [];
  const { enqueued } = await enqueueCoalescedWorkflowTurn(
    client,
    toTurnRunRef(run, req.traceContext ?? task.trace_context),
  );
  if (enqueued) {
    wakeups.push({
      tenantId: run.tenant_id,
      queueName: run.queue_name,
      queueMode: toQueueMode(run.is_shadow),
      taskType: "WORKFLOW_TURN",
      runId: run.id,
    });
  }

  // 6. Append ACTIVITY_COMPLETED + advance last_seq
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

  return { ok: true, wakeups, runId: run.id, workflowName: run.workflow_name, lastSeq: nextSeq };
}

export interface DeadLetterTaskRowLike {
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
}

export function mapDeadLetterTaskInput(row: DeadLetterTaskRowLike) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    namespace: row.namespace,
    queueName: row.queue_name,
    queueMode: row.queue_mode,
    taskType: row.task_type,
    scheduledSeq: row.scheduled_seq,
    commandId: row.command_id,
    activityName: row.activity_name,
    payloadJson: row.payload_json,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    traceContext: row.trace_context,
  };
}

/**
 * Shared dead-letter archiver used by both worker `/fail` and the expired-lease reaper.
 * Assumes caller already holds the workflow_runs (#1) and task_queue (#5) row locks.
 */
export async function archiveDeadLetterTask(
  client: pg.PoolClient,
  opts: {
    task: ReturnType<typeof mapDeadLetterTaskInput>;
    run: {
      id: string;
      tenantId: string;
      namespace: string;
      queueName: string;
      isShadow: boolean;
      status: WorkflowRunStatus;
      lastSeq: number;
    };
    error: SerializedErrorEnvelope;
    failureReason: string;
    workerBuildId?: string | null;
  },
): Promise<{ nextSeq: number; wakeups: WakeupHint[] }> {
  const { task, run, error, failureReason } = opts;
  const wakeups: WakeupHint[] = [];
  const isRunnable = isRunnableStatus(run.status);

  // If an exhausted WORKFLOW_TURN fails a runnable run, cancel open approvals (#2), timers (#3),
  // and other queued tasks (#5) BEFORE deleting/archiving (#5) and appending WORKFLOW_FAILED (#6).
  if (task.taskType === "WORKFLOW_TURN" && isRunnable) {
    await cleanupOpenRunResources(client, run.id, `Workflow failed (${failureReason})`, {
      skipTaskId: task.id,
    });
  }

  // #5 task_queue + dead_letter_tasks
  await client.query("DELETE FROM chronograph.task_queue WHERE id = $1", [task.id]);
  await client.query(
    `INSERT INTO chronograph.dead_letter_tasks (
       original_task_id, tenant_id, namespace, queue_name, queue_mode, task_type,
       run_id, scheduled_seq, command_id, activity_name, payload_json,
       attempt, max_attempts, last_error, failure_reason, trace_context
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14::jsonb,$15,$16::jsonb)`,
    [
      task.id,
      task.tenantId,
      task.namespace,
      task.queueName,
      task.queueMode,
      task.taskType,
      run.id,
      task.scheduledSeq,
      task.commandId,
      task.activityName,
      JSON.stringify(task.payloadJson),
      task.attempt,
      task.maxAttempts,
      JSON.stringify(error),
      failureReason,
      task.traceContext ? JSON.stringify(task.traceContext) : null,
    ],
  );

  // #5 coalesce WORKFLOW_TURN before #6 workflow_events
  if (task.taskType === "ACTIVITY" && isRunnable) {
    const { enqueued } = await enqueueCoalescedWorkflowTurn(client, {
      id: run.id,
      tenantId: run.tenantId,
      namespace: run.namespace,
      queueName: run.queueName,
      isShadow: run.isShadow,
      traceContext: task.traceContext,
    });
    if (enqueued) {
      wakeups.push({
        tenantId: run.tenantId,
        queueName: run.queueName,
        queueMode: toQueueMode(run.isShadow),
        taskType: "WORKFLOW_TURN",
        runId: run.id,
      });
    }
  }

  // #6 workflow_events
  const nextSeq = run.lastSeq + 1;
  if (task.taskType === "ACTIVITY") {
    await appendWorkflowEvent(client, {
      runId: run.id,
      seq: nextSeq,
      tenantId: run.tenantId,
      eventType: "ACTIVITY_FAILED",
      commandId: task.commandId,
      scheduledSeq: task.scheduledSeq,
      workerBuildId: opts.workerBuildId ?? null,
      payload: {
        activityName: task.activityName ?? "unknown",
        attempt: task.attempt,
        error,
      },
      traceContext: task.traceContext,
    });
    await client.query("UPDATE chronograph.workflow_runs SET last_seq = $2 WHERE id = $1", [
      run.id,
      nextSeq,
    ]);
  } else if (isRunnable) {
    await appendWorkflowEvent(client, {
      runId: run.id,
      seq: nextSeq,
      tenantId: run.tenantId,
      eventType: "WORKFLOW_FAILED",
      workerBuildId: opts.workerBuildId ?? null,
      payload: { error },
      traceContext: task.traceContext,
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
      [run.id, nextSeq, JSON.stringify(error)],
    );
  }

  return { nextSeq: task.taskType === "ACTIVITY" || isRunnable ? nextSeq : run.lastSeq, wakeups };
}

interface PlannedCommand {
  cmd: WorkflowCommand;
  seq: number;
}

/**
 * Completes a WORKFLOW_TURN task following strict global 6-table lock order:
 *   1. workflow_runs -> 2. approval_requests -> 3. timers -> 4. pending_signals ->
 *   5. task_queue -> 6. workflow_events.
 */
export async function completeWorkflowTurn(
  client: pg.PoolClient,
  taskId: string,
  req: CompleteTurnRequest,
  scope?: WorkerScope,
): Promise<{
  ok: boolean;
  conflict?: "FENCE_MISMATCH" | "STALE_HISTORY" | "FORBIDDEN";
  nextRunId?: string;
  runId?: string;
  workflowName?: string;
  lastSeq?: number;
  wakeups: WakeupHint[];
}> {
  const checked = await lookupTaskScope(client, taskId, scope);
  if (!checked.ok) return { ok: false, conflict: checked.conflict, wakeups: [] };

  // 1. Lock workflow_runs
  const runRes = await client.query<{
    id: string;
    workflow_id: string;
    tenant_id: string;
    namespace: string;
    workflow_name: string;
    queue_name: string;
    is_shadow: boolean;
    status: WorkflowRunStatus;
    last_seq: number;
    has_pending_events: boolean;
    trace_context: TraceContext | null;
  }>(
    `SELECT id, workflow_id, tenant_id, namespace, workflow_name, queue_name,
            is_shadow, status, last_seq, has_pending_events, trace_context
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [checked.runId],
  );
  const run = runRes.rows[0];
  if (!run) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // Never execute turns for terminal or quarantined runs; retire the stale turn if still present
  if (!isRunnableStatus(run.status)) {
    await client.query(
      `DELETE FROM chronograph.task_queue
       WHERE id = $1 AND run_id = $2 AND task_type = 'WORKFLOW_TURN' AND fence_token = $3`,
      [taskId, run.id, req.fenceToken],
    );
    return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };
  }

  // Unlocked pre-check of fence_token (re-verified authoritatively at step #5 DELETE under SAVEPOINT)
  const peekTurn = await client.query<{
    id: string;
    lease_owner: string | null;
    trace_context: TraceContext | null;
  }>(
    `SELECT id, lease_owner, trace_context
     FROM chronograph.task_queue
     WHERE id = $1
       AND run_id = $2
       AND task_type = 'WORKFLOW_TURN'
       AND fence_token = $3
       AND status = 'LEASED'`,
    [taskId, run.id, req.fenceToken],
  );
  const turnPreview = peekTurn.rows[0];
  if (!turnPreview) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // Check unconsumed live pending_signals (#4)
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

  const traceCtx = req.traceContext ?? turnPreview.trace_context ?? run.trace_context;
  const queueMode: QueueMode = toQueueMode(run.is_shadow);
  const wakeups: WakeupHint[] = [];

  const isTerminalOutcome =
    req.outcome === "COMPLETE" ||
    req.outcome === "FAIL" ||
    req.outcome === "CONTINUE_AS_NEW";
  const requiresStrictSeq = isTerminalOutcome || req.hasRaceResolution;

  // Fast paths that touch only #5 (task_queue) + #1 (workflow_runs): STALE_HISTORY & QUARANTINE
  if (requiresStrictSeq && (run.last_seq !== req.expectedLastSeq || unconsumedSignals > 0)) {
    const delRes = await client.query<{ id: string }>(
      `DELETE FROM chronograph.task_queue
       WHERE id = $1 AND run_id = $2 AND task_type = 'WORKFLOW_TURN'
         AND fence_token = $3 AND status = 'LEASED'
       RETURNING id`,
      [taskId, run.id, req.fenceToken],
    );
    if (delRes.rows.length === 0) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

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
      runId: run.id,
    });
    return { ok: false, conflict: "STALE_HISTORY", wakeups, runId: run.id, workflowName: run.workflow_name };
  }

  if (req.outcome === "QUARANTINE") {
    const delRes = await client.query<{ id: string }>(
      `DELETE FROM chronograph.task_queue
       WHERE id = $1 AND run_id = $2 AND task_type = 'WORKFLOW_TURN'
         AND fence_token = $3 AND status = 'LEASED'
       RETURNING id`,
      [taskId, run.id, req.fenceToken],
    );
    if (delRes.rows.length === 0) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

    await client.query(
      `UPDATE chronograph.workflow_runs
       SET status = 'QUARANTINED_NONDETERMINISM',
           quarantine_diff_json = $2::jsonb,
           has_pending_events = false,
           updated_at = now()
       WHERE id = $1`,
      [run.id, JSON.stringify(req.quarantineDiff ?? {})],
    );
    return { ok: true, wakeups, runId: run.id, workflowName: run.workflow_name, lastSeq: run.last_seq };
  }

  // Pre-assign deterministic sequence numbers so DB mutations execute in strict lock order:
  // #2 approval_requests -> #3 timers -> #5 task_queue -> #6 workflow_events
  let seq = run.last_seq;
  const turnStartSeq = ++seq;
  const planned: PlannedCommand[] = req.commands.map((cmd) => ({ cmd, seq: ++seq }));

  await client.query("SAVEPOINT sp_turn_commit");

  // #2 approval_requests
  const approvalIdBySeq = new Map<number, string>();
  for (const { cmd, seq: cmdSeq } of planned) {
    if (cmd.type !== "REQUEST_APPROVAL") continue;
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
        cmdSeq,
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
    approvalIdBySeq.set(cmdSeq, approvalInsert.rows[0]!.id);
  }
  if (isTerminalOutcome) {
    await client.query(
      `UPDATE chronograph.approval_requests
       SET status = 'EXPIRED', decided_at = now(), decision_reason = $2
       WHERE run_id = $1 AND status = 'PENDING'`,
      [run.id, `Run ended (${req.outcome})`],
    );
  }

  // #3 timers
  for (const { cmd, seq: cmdSeq } of planned) {
    if (cmd.type === "CANCEL_TIMER") {
      await client.query(
        `UPDATE chronograph.timers
         SET canceled_at = now()
         WHERE run_id = $1 AND scheduled_seq = $2 AND fired_at IS NULL AND canceled_at IS NULL`,
        [run.id, cmd.scheduledSeq],
      );
    } else if (cmd.type === "START_TIMER") {
      await client.query(
        `INSERT INTO chronograph.timers (
           tenant_id, run_id, scheduled_seq, command_id, kind, fire_at, trace_context
         ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb)`,
        [
          run.tenant_id,
          run.id,
          cmdSeq,
          cmd.commandId,
          cmd.kind,
          cmd.fireAt,
          traceCtx ? JSON.stringify(traceCtx) : null,
        ],
      );
    } else if (cmd.type === "REQUEST_APPROVAL" && cmd.expiresAt) {
      await client.query(
        `INSERT INTO chronograph.timers (
           tenant_id, run_id, scheduled_seq, command_id, kind, fire_at, trace_context
         ) VALUES ($1, $2, $3, $4, 'APPROVAL_TIMEOUT', $5::timestamptz, $6::jsonb)`,
        [
          run.tenant_id,
          run.id,
          cmdSeq,
          cmd.commandId,
          cmd.expiresAt,
          traceCtx ? JSON.stringify(traceCtx) : null,
        ],
      );
    }
  }
  if (isTerminalOutcome) {
    await client.query(
      `UPDATE chronograph.timers
       SET canceled_at = now()
       WHERE run_id = $1 AND fired_at IS NULL AND canceled_at IS NULL`,
      [run.id],
    );
  }

  // #5 task_queue: authoritative fenced delete of leased WORKFLOW_TURN
  const delRes = await client.query<{ id: string; lease_owner: string | null }>(
    `DELETE FROM chronograph.task_queue
     WHERE id = $1
       AND run_id = $2
       AND task_type = 'WORKFLOW_TURN'
       AND fence_token = $3
       AND status = 'LEASED'
     RETURNING id, lease_owner`,
    [taskId, run.id, req.fenceToken],
  );
  const deletedTurn = delRes.rows[0];
  if (!deletedTurn) {
    await client.query("ROLLBACK TO SAVEPOINT sp_turn_commit");
    await client.query("RELEASE SAVEPOINT sp_turn_commit");
    return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };
  }
  await client.query("RELEASE SAVEPOINT sp_turn_commit");

  // #5 task_queue: command activity schedules, cancellations, terminal cleanup, and turn coalescing (ALL before #6)
  for (const { cmd, seq: cmdSeq } of planned) {
    if (cmd.type === "CANCEL_ACTIVITY") {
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
    } else if (cmd.type === "SCHEDULE_ACTIVITY") {
      const activityQueue = cmd.queueName ?? run.queue_name;
      await client.query(
        `INSERT INTO chronograph.task_queue (
           tenant_id, namespace, queue_name, queue_mode, task_type,
           run_id, scheduled_seq, command_id, activity_name, payload_json,
           status, max_attempts, timeout_ms, trace_context
         ) VALUES ($1, $2, $3, $4, 'ACTIVITY', $5, $6, $7, $8, $9::jsonb, 'PENDING', $10, $11, $12::jsonb)`,
        [
          run.tenant_id,
          run.namespace,
          activityQueue,
          queueMode,
          run.id,
          cmdSeq,
          cmd.commandId,
          cmd.activityName,
          JSON.stringify(cmd.input),
          cmd.maxAttempts,
          cmd.timeoutMs ?? null,
          traceCtx ? JSON.stringify(traceCtx) : null,
        ],
      );
      wakeups.push({
        tenantId: run.tenant_id,
        queueName: activityQueue,
        queueMode,
        taskType: "ACTIVITY",
        runId: run.id,
      });
    }
  }

  if (isTerminalOutcome) {
    await client.query(
      `DELETE FROM chronograph.task_queue
       WHERE run_id = $1 AND status = 'PENDING'`,
      [run.id],
    );
    await client.query(
      `UPDATE chronograph.task_queue
       SET cancel_requested = true
       WHERE run_id = $1 AND status = 'LEASED'`,
      [run.id],
    );
  }

  let nextRunId: string | undefined;
  const nextInputForContinue =
    req.outcome === "CONTINUE_AS_NEW"
      ? (req.nextInput ?? { v: 1, encoding: "superjson" as const, data: null })
      : undefined;

  if (req.outcome === "CONTINUE_AS_NEW" && nextInputForContinue) {
    // Transition current run out of active unique constraint before creating successor run + its #5 task_queue row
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
        JSON.stringify(nextInputForContinue),
        traceCtx ? JSON.stringify(traceCtx) : null,
      ],
    );
    nextRunId = newRunRes.rows[0]!.id;

    await client.query(
      `INSERT INTO chronograph.run_fork_segments (run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq)
       VALUES ($1, 0, $2, $1, 1, $3)`,
      [nextRunId, run.tenant_id, MAX_OPEN_SEQ],
    );

    await enqueueCoalescedWorkflowTurn(client, {
      id: nextRunId,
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
      runId: nextRunId,
    });
  } else if (req.outcome === "SUSPEND" && (run.has_pending_events || unconsumedSignals > 0)) {
    await enqueueCoalescedWorkflowTurn(client, toTurnRunRef(run, traceCtx));
    wakeups.push({
      tenantId: run.tenant_id,
      queueName: run.queue_name,
      queueMode,
      taskType: "WORKFLOW_TURN",
      runId: run.id,
    });
  }

  // #6 workflow_events
  const appendAt = async (
    targetSeq: number,
    eventType: Parameters<typeof appendWorkflowEvent>[1]["eventType"],
    payload: unknown,
    opts?: { commandId?: string | null; scheduledSeq?: number | null },
  ): Promise<void> => {
    await appendWorkflowEvent(client, {
      runId: run.id,
      seq: targetSeq,
      tenantId: run.tenant_id,
      eventType,
      commandId: opts?.commandId ?? null,
      scheduledSeq: opts?.scheduledSeq ?? null,
      workerBuildId: req.workerBuildId,
      payload,
      traceContext: traceCtx,
    });
  };

  await appendAt(turnStartSeq, "WORKFLOW_TURN_STARTED", {
    turnTaskId: taskId,
    workerId: deletedTurn.lease_owner ?? "unknown",
  });

  for (const { cmd, seq: cmdSeq } of planned) {
    switch (cmd.type) {
      case "SCHEDULE_ACTIVITY":
        await appendAt(
          cmdSeq,
          "ACTIVITY_SCHEDULED",
          {
            activityName: cmd.activityName,
            queueName: cmd.queueName ?? run.queue_name,
            input: cmd.input,
            maxAttempts: cmd.maxAttempts,
            ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
          },
          { commandId: cmd.commandId },
        );
        break;
      case "START_TIMER":
        await appendAt(
          cmdSeq,
          "TIMER_STARTED",
          { timerKey: cmd.timerKey, kind: cmd.kind, fireAt: cmd.fireAt },
          { commandId: cmd.commandId },
        );
        break;
      case "CANCEL_TIMER":
        await appendAt(
          cmdSeq,
          "TIMER_CANCELED",
          { timerKey: cmd.timerKey, reason: cmd.reason },
          { commandId: cmd.commandId, scheduledSeq: cmd.scheduledSeq },
        );
        break;
      case "CANCEL_ACTIVITY":
        await appendAt(
          cmdSeq,
          "ACTIVITY_CANCEL_REQUESTED",
          { activityName: cmd.activityName, reason: cmd.reason },
          { commandId: cmd.commandId, scheduledSeq: cmd.scheduledSeq },
        );
        break;
      case "REQUEST_APPROVAL":
        await appendAt(
          cmdSeq,
          "APPROVAL_REQUESTED",
          {
            approvalId: approvalIdBySeq.get(cmdSeq)!,
            approvalKey: cmd.approvalKey,
            requiredRole: cmd.requiredRole,
            requirePasskey: cmd.requirePasskey,
            payload: cmd.payload,
            expiresAt: cmd.expiresAt,
          },
          { commandId: cmd.commandId },
        );
        break;
      case "RECORD_CLOCK":
        await appendAt(
          cmdSeq,
          "CLOCK_RECORDED",
          { isoTimestamp: cmd.isoTimestamp, epochMs: cmd.epochMs },
          { commandId: cmd.commandId },
        );
        break;
      case "RECORD_UUID":
        await appendAt(cmdSeq, "UUID_RECORDED", { uuid: cmd.uuid }, { commandId: cmd.commandId });
        break;
      case "RECORD_PATCH":
        await appendAt(
          cmdSeq,
          "PATCH_MARKER",
          { patchId: cmd.patchId, branchPath: cmd.branchPath },
          { commandId: cmd.commandId },
        );
        break;
      case "RESOLVE_RACE":
        await appendAt(
          cmdSeq,
          "RACE_RESOLVED",
          { raceId: cmd.raceId, winnerBranchKey: cmd.winnerBranchKey },
          { commandId: cmd.commandId },
        );
        break;
    }
  }

  if (req.outcome === "COMPLETE") {
    await appendAt(++seq, "WORKFLOW_COMPLETED", {
      output: req.output ?? { v: 1, encoding: "superjson", data: null },
    });
    await appendAt(++seq, "WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });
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
    await appendAt(++seq, "WORKFLOW_FAILED", { error: req.error });
    await appendAt(++seq, "WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });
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
  } else if (req.outcome === "CONTINUE_AS_NEW" && nextRunId && nextInputForContinue) {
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
        input: nextInputForContinue,
      },
      traceContext: traceCtx,
    });

    await appendAt(++seq, "WORKFLOW_CONTINUED_AS_NEW", {
      nextRunId,
      nextInput: nextInputForContinue,
    });
    await appendAt(++seq, "WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });

    await client.query(
      `UPDATE chronograph.workflow_runs
       SET last_seq = $2,
           continued_to_run_id = $3
       WHERE id = $1`,
      [run.id, seq, nextRunId],
    );
  } else {
    // SUSPEND (non-terminal)
    await appendAt(++seq, "WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });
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
  }

  return {
    ok: true,
    ...(nextRunId !== undefined ? { nextRunId } : {}),
    runId: run.id,
    workflowName: run.workflow_name,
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
  scope?: WorkerScope,
): Promise<{
  ok: boolean;
  conflict?: "FENCE_MISMATCH" | "FORBIDDEN";
  deadLettered: boolean;
  queueName?: string;
  taskType?: TaskType;
  workflowName?: string;
  runId?: string;
  lastSeq?: number;
  wakeups: WakeupHint[];
  retryAfterMs?: number;
  retryWakeup?: WakeupHint;
}> {
  const checked = await lookupTaskScope(client, taskId, scope);
  if (!checked.ok) {
    return { ok: false, conflict: checked.conflict, deadLettered: false, wakeups: [] };
  }

  // 1. Lock workflow_runs
  const runRes = await client.query<{
    id: string;
    tenant_id: string;
    namespace: string;
    workflow_name: string;
    queue_name: string;
    is_shadow: boolean;
    status: WorkflowRunStatus;
    last_seq: number;
  }>(
    `SELECT id, tenant_id, namespace, workflow_name, queue_name, is_shadow, status, last_seq
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [checked.runId],
  );
  const run = runRes.rows[0];
  if (!run) return { ok: false, conflict: "FENCE_MISMATCH", deadLettered: false, wakeups: [] };

  // 5. Lock task_queue row guarded by fence_token
  const taskRes = await client.query<DeadLetterTaskRowLike & { cancel_requested: boolean }>(
    `SELECT id, tenant_id, namespace, queue_name, queue_mode, task_type,
            scheduled_seq, command_id, activity_name, payload_json,
            cancel_requested, attempt, max_attempts, trace_context
     FROM chronograph.task_queue
     WHERE id = $1 AND fence_token = $2 AND status = 'LEASED'
     FOR UPDATE`,
    [taskId, req.fenceToken],
  );
  const task = taskRes.rows[0];
  if (!task) return { ok: false, conflict: "FENCE_MISMATCH", deadLettered: false, wakeups: [] };

  const isRunnable = isRunnableStatus(run.status);
  // Retire canceled tasks or tasks belonging to non-runnable runs cleanly without retrying or restarting
  if (task.cancel_requested || !isRunnable) {
    await client.query("DELETE FROM chronograph.task_queue WHERE id = $1", [task.id]);
    return {
      ok: true,
      deadLettered: false,
      queueName: task.queue_name,
      taskType: task.task_type,
      workflowName: run.workflow_name,
      runId: run.id,
      wakeups: [],
    };
  }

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
    return {
      ok: true,
      deadLettered: false,
      queueName: task.queue_name,
      taskType: task.task_type,
      workflowName: run.workflow_name,
      runId: run.id,
      wakeups: [],
      retryAfterMs: backoffMs,
      retryWakeup: {
        tenantId: task.tenant_id,
        queueName: task.queue_name,
        queueMode: task.queue_mode,
        taskType: task.task_type,
        runId: run.id,
      },
    };
  }

  const archived = await archiveDeadLetterTask(client, {
    task: mapDeadLetterTaskInput(task),
    run: {
      id: run.id,
      tenantId: run.tenant_id,
      namespace: run.namespace,
      queueName: run.queue_name,
      isShadow: run.is_shadow,
      status: run.status,
      lastSeq: run.last_seq,
    },
    error: req.error,
    failureReason: req.retryable ? "MAX_ATTEMPTS_EXHAUSTED" : "NON_RETRYABLE_ERROR",
    workerBuildId: req.workerBuildId,
  });

  return {
    ok: true,
    deadLettered: true,
    queueName: task.queue_name,
    taskType: task.task_type,
    workflowName: run.workflow_name,
    runId: run.id,
    lastSeq: archived.nextSeq,
    wakeups: archived.wakeups,
  };
}
