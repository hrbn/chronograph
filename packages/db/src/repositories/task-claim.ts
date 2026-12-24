import type pg from "pg";
import type {
  ClaimedTask,
  EncodedPayload,
  MockOverridesMap,
  QueueMode,
  TaskType,
  TraceContext,
} from "@hrbn/chronograph-protocol";
import { appendWorkflowEvent } from "./events.js";
import { toQueueMode, type WakeupHint } from "./run-lifecycle.js";

export interface WorkerScope {
  namespace: string;
  allowedQueues: string[];
  queueMode: QueueMode;
}

export async function lookupTaskScope(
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
  const skippedRunIds = new Set<string>();

  for (let attempt = 0; attempt < 3; attempt++) {
    // Phase A: unlocked peek joined against runnable workflow_runs so orphaned PENDING tasks
    // on terminal or quarantined runs can never starve peekLimit slots at the head of the queue.
    const peekRes = await client.query<{ id: string; run_id: string }>(
      `SELECT t.id, t.run_id
       FROM chronograph.task_queue t
       JOIN chronograph.workflow_runs r
         ON r.id = t.run_id
       WHERE t.tenant_id = $1
         AND t.namespace = $2
         AND t.queue_name = $3
         AND t.queue_mode = $4
         AND t.task_type = $5
         AND t.status = 'PENDING'
         AND t.cancel_requested = false
         AND t.available_at <= now()
         AND r.status IN ('RUNNING', 'SUSPENDED')
       ORDER BY t.available_at ASC, t.id ASC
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
    // Preserve FIFO order from peekRes when selecting up to params.limit runs so high-UUID runs
    // cannot starve behind newer lower-UUID arrivals, then sort only the selected slice by UUID
    // for deadlock-free ascending lock order.
    const distinctRunsFifo: string[] = [];
    const seenRuns = new Set<string>();
    for (const row of peekRes.rows) {
      if (!seenRuns.has(row.run_id)) {
        seenRuns.add(row.run_id);
        distinctRunsFifo.push(row.run_id);
      }
    }
    const freshRunsFifo = distinctRunsFifo.filter((id) => !skippedRunIds.has(id));
    const fifoPool = freshRunsFifo.length > 0 ? freshRunsFifo : distinctRunsFifo;
    const targetRunIds = fifoPool.slice(0, params.limit).sort();

    // 1. Lock the selected FIFO slice (<= params.limit) in ascending ID order with SKIP LOCKED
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
      [targetRunIds],
    );
    if (runsRes.rows.length === 0) {
      for (const id of targetRunIds) skippedRunIds.add(id);
      continue;
    }

    const runMap = new Map(runsRes.rows.map((r) => [r.id, r]));
    const lockedRunIds = [...runMap.keys()];

    // 4. Lock pending_signals BEFORE task_queue in a single batched query for live WORKFLOW_TURN tasks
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
      const liveRuns = runsRes.rows.filter((r) => !r.is_shadow);
      if (liveRuns.length > 0) {
        const runIdByKey = new Map<string, string>();
        const namespaces: string[] = [];
        const workflowIds: string[] = [];
        for (const run of liveRuns) {
          runIdByKey.set(`${run.namespace}\0${run.workflow_id}`, run.id);
          namespaces.push(run.namespace);
          workflowIds.push(run.workflow_id);
        }
        const sigRes = await client.query<{
          id: string;
          namespace: string;
          workflow_id: string;
          signal_name: string;
          idempotency_key: string;
          payload_json: EncodedPayload;
          trace_context: TraceContext | null;
        }>(
          `SELECT s.id, s.namespace, s.workflow_id, s.signal_name,
                  s.idempotency_key, s.payload_json, s.trace_context
           FROM chronograph.pending_signals s
           JOIN unnest($2::text[], $3::text[]) AS k(ns, wf_id)
             ON s.namespace = k.ns AND s.workflow_id = k.wf_id
           WHERE s.tenant_id = $1
             AND s.consumed_at IS NULL
           ORDER BY s.id ASC
           FOR UPDATE OF s`,
          [params.tenantId, namespaces, workflowIds],
        );
        for (const sig of sigRes.rows) {
          const runId = runIdByKey.get(`${sig.namespace}\0${sig.workflow_id}`);
          if (!runId) continue;
          const list = pendingSignalsByRun.get(runId);
          if (list) list.push(sig);
          else pendingSignalsByRun.set(runId, [sig]);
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

    if (claimed.rows.length === 0) {
      for (const id of lockedRunIds) skippedRunIds.add(id);
      continue;
    }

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
  const lockRes = await client.query<{
    id: string;
    tenant_id: string;
    queue_name: string;
    queue_mode: QueueMode;
    task_type: TaskType;
    run_id: string;
    cancel_requested: boolean;
  }>(
    `SELECT id, tenant_id, queue_name, queue_mode, task_type, run_id, cancel_requested
     FROM chronograph.task_queue
     WHERE id = $1
       AND fence_token = $2
       AND status = 'LEASED'${scopeClause}
     FOR UPDATE`,
    params,
  );
  const row = lockRes.rows[0];
  if (!row) return { released: false };

  // Never transition a cancel_requested task back to PENDING (claimTaskBatch skips it forever).
  if (row.cancel_requested) {
    await client.query("DELETE FROM chronograph.task_queue WHERE id = $1", [row.id]);
    return { released: true };
  }

  await client.query(
    `UPDATE chronograph.task_queue
     SET status = 'PENDING',
         lease_owner = NULL,
         leased_until = NULL,
         attempt = GREATEST(0, attempt - 1)
     WHERE id = $1`,
    [row.id],
  );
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
