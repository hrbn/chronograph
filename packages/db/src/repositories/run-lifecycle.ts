import type pg from "pg";
import type {
  QueueMode,
  TaskType,
  TraceContext,
  WorkflowRunStatus,
} from "@hrbn/chronograph-protocol";

export function toQueueMode(isShadow: boolean): QueueMode {
  return isShadow ? "shadow" : "live";
}

export function isRunnableStatus(status: WorkflowRunStatus): boolean {
  return status === "RUNNING" || status === "SUSPENDED";
}

export function isTerminalStatus(status: WorkflowRunStatus): boolean {
  return (
    status === "COMPLETED" ||
    status === "FAILED" ||
    status === "CANCELED" ||
    status === "CONTINUED_AS_NEW"
  );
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

export interface WakeupHint {
  tenantId: string;
  queueName: string;
  queueMode: QueueMode;
  taskType: TaskType;
  runId?: string;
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
