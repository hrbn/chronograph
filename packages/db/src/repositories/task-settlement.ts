import type pg from "pg";
import type {
  CompleteActivityRequest,
  FailTaskRequest,
  QueueMode,
  SerializedErrorEnvelope,
  TaskType,
  TraceContext,
  WorkflowRunStatus,
} from "@hrbn/chronograph-protocol";
import { appendWorkflowEvent } from "./events.js";
import {
  cleanupOpenRunResources,
  enqueueCoalescedWorkflowTurn,
  isRunnableStatus,
  isTerminalStatus,
  toQueueMode,
  toTurnRunRef,
  type WakeupHint,
} from "./run-lifecycle.js";
import { lookupTaskScope, type WorkerScope } from "./task-claim.js";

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

  // Never append ACTIVITY_COMPLETED to terminal runs; retire the stale activity task cleanly.
  // For QUARANTINED_NONDETERMINISM, record ACTIVITY_COMPLETED without coalescing a turn so
  // unquarantineWorkflowRun resumes with the completed result intact.
  if (isTerminalStatus(run.status)) {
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
  if (isRunnableStatus(run.status)) {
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
): Promise<{ nextSeq: number; runStatus: WorkflowRunStatus; wakeups: WakeupHint[] }> {
  const { task, run, error, failureReason } = opts;
  const wakeups: WakeupHint[] = [];
  const isRunnable = isRunnableStatus(run.status);
  const isTerminal = isTerminalStatus(run.status);
  let nextRunStatus: WorkflowRunStatus = run.status;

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

  // #5 coalesce WORKFLOW_TURN before #6 workflow_events (only for runnable runs)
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
  let finalSeq = run.lastSeq;
  if (task.taskType === "ACTIVITY" && !isTerminal) {
    const nextSeq = run.lastSeq + 1;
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
    finalSeq = nextSeq;
  } else if (task.taskType === "WORKFLOW_TURN" && isRunnable) {
    const nextSeq = run.lastSeq + 1;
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
    finalSeq = nextSeq;
    nextRunStatus = "FAILED";
  }

  return { nextSeq: finalSeq, runStatus: nextRunStatus, wakeups };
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
  const isTerminal = isTerminalStatus(run.status);
  // Retire canceled tasks, tasks belonging to terminal runs, or stale WORKFLOW_TURN tasks on quarantined runs.
  // For in-flight ACTIVITY tasks on QUARANTINED_NONDETERMINISM runs, preserve retry/DLQ event recording without waking turns.
  if (task.cancel_requested || isTerminal || (!isRunnable && task.task_type !== "ACTIVITY")) {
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
      ...(isRunnable
        ? {
            retryAfterMs: backoffMs,
            retryWakeup: {
              tenantId: task.tenant_id,
              queueName: task.queue_name,
              queueMode: task.queue_mode,
              taskType: task.task_type,
              runId: run.id,
            },
          }
        : {}),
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
