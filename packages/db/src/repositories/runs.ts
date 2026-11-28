import type pg from "pg";
import type {
  QuarantineDiff,
  QueueMode,
  TraceContext,
  WorkflowRunStatus,
  WorkflowRunSummary,
} from "@chronograph/protocol";
import { appendWorkflowEvent } from "./events.js";

interface RunRow {
  id: string;
  workflow_id: string;
  tenant_id: string;
  namespace: string;
  workflow_name: string;
  queue_name: string;
  status: WorkflowRunStatus;
  parent_run_id: string | null;
  forked_from_seq: number | null;
  is_shadow: boolean;
  last_seq: number;
  quarantine_diff_json: QuarantineDiff | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

function mapRunSummary(r: RunRow): WorkflowRunSummary {
  return {
    id: r.id,
    workflowId: r.workflow_id,
    tenantId: r.tenant_id,
    namespace: r.namespace,
    workflowName: r.workflow_name,
    queueName: r.queue_name,
    status: r.status,
    parentRunId: r.parent_run_id,
    forkedFromSeq: r.forked_from_seq,
    isShadow: r.is_shadow,
    lastSeq: r.last_seq,
    quarantineDiff: r.quarantine_diff_json,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    completedAt: r.completed_at ? r.completed_at.toISOString() : null,
  };
}

export async function listWorkflowRuns(
  client: pg.PoolClient,
  opts: {
    namespace?: string;
    status?: WorkflowRunStatus;
    workflowName?: string;
    limit?: number;
  } = {},
): Promise<WorkflowRunSummary[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (opts.namespace) {
    params.push(opts.namespace);
    conditions.push(`namespace = $${params.length}`);
  }
  if (opts.status) {
    params.push(opts.status);
    conditions.push(`status = $${params.length}`);
  }
  if (opts.workflowName) {
    params.push(opts.workflowName);
    conditions.push(`workflow_name = $${params.length}`);
  }
  params.push(opts.limit ?? 50);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const res = await client.query<RunRow>(
    `SELECT id, workflow_id, tenant_id, namespace, workflow_name, queue_name, status,
            parent_run_id, forked_from_seq, is_shadow, last_seq, quarantine_diff_json,
            created_at, updated_at, completed_at
     FROM chronograph.workflow_runs
     ${where}
     ORDER BY updated_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return res.rows.map(mapRunSummary);
}

export async function getWorkflowRun(
  client: pg.PoolClient,
  runId: string,
): Promise<WorkflowRunSummary | null> {
  const res = await client.query<RunRow>(
    `SELECT id, workflow_id, tenant_id, namespace, workflow_name, queue_name, status,
            parent_run_id, forked_from_seq, is_shadow, last_seq, quarantine_diff_json,
            created_at, updated_at, completed_at
     FROM chronograph.workflow_runs
     WHERE id = $1`,
    [runId],
  );
  return res.rows[0] ? mapRunSummary(res.rows[0]) : null;
}

/**
 * Cancels a run following the global 6-table lock order:
 * 1. workflow_runs -> 2. approval_requests -> 3. timers -> 5. task_queue -> 6. workflow_events.
 */
export async function cancelWorkflowRun(
  client: pg.PoolClient,
  opts: { runId: string; actorId: string; reason: string; traceContext?: TraceContext | null },
): Promise<{ canceled: boolean; status: WorkflowRunStatus | null }> {
  const runRes = await client.query<{
    id: string;
    tenant_id: string;
    status: WorkflowRunStatus;
    last_seq: number;
  }>(
    `SELECT id, tenant_id, status, last_seq
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [opts.runId],
  );
  const run = runRes.rows[0];
  if (!run) return { canceled: false, status: null };
  if (run.status === "COMPLETED" || run.status === "FAILED" || run.status === "CANCELED" || run.status === "CONTINUED_AS_NEW") {
    return { canceled: false, status: run.status };
  }

  // 2. approval_requests
  await client.query(
    `UPDATE chronograph.approval_requests
     SET status = 'EXPIRED', decided_at = now(), decision_reason = $2
     WHERE run_id = $1 AND status = 'PENDING'`,
    [run.id, `Run canceled: ${opts.reason}`],
  );

  // 3. timers
  await client.query(
    `UPDATE chronograph.timers
     SET canceled_at = now()
     WHERE run_id = $1 AND fired_at IS NULL AND canceled_at IS NULL`,
    [run.id],
  );

  // 5. task_queue: delete PENDING rows, flag LEASED rows with cancel_requested = true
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

  // 6. workflow_events + lifecycle status transition
  const nextSeq = run.last_seq + 1;
  await appendWorkflowEvent(client, {
    runId: run.id,
    seq: nextSeq,
    tenantId: run.tenant_id,
    eventType: "WORKFLOW_CANCELED",
    payload: { actorId: opts.actorId, reason: opts.reason },
    traceContext: opts.traceContext ?? null,
  });

  await client.query(
    `UPDATE chronograph.workflow_runs
     SET status = 'CANCELED',
         last_seq = $2,
         has_pending_events = false,
         updated_at = now(),
         completed_at = now()
     WHERE id = $1`,
    [run.id, nextSeq],
  );

  return { canceled: true, status: "CANCELED" };
}

export async function unquarantineWorkflowRun(
  client: pg.PoolClient,
  opts: { runId: string; actorId: string; reason: string; traceContext?: TraceContext | null },
): Promise<{ unquarantined: boolean; queueName?: string; queueMode?: QueueMode; tenantId?: string }> {
  const runRes = await client.query<{
    id: string;
    tenant_id: string;
    namespace: string;
    queue_name: string;
    is_shadow: boolean;
    status: WorkflowRunStatus;
    last_seq: number;
  }>(
    `SELECT id, tenant_id, namespace, queue_name, is_shadow, status, last_seq
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [opts.runId],
  );
  const run = runRes.rows[0];
  if (!run || run.status !== "QUARANTINED_NONDETERMINISM") {
    return { unquarantined: false };
  }

  const nextSeq = run.last_seq + 1;
  await appendWorkflowEvent(client, {
    runId: run.id,
    seq: nextSeq,
    tenantId: run.tenant_id,
    eventType: "WORKFLOW_UNQUARANTINED",
    payload: { actorId: opts.actorId, reason: opts.reason },
    traceContext: opts.traceContext ?? null,
  });

  await client.query(
    `UPDATE chronograph.workflow_runs
     SET status = 'RUNNING',
         last_seq = $2,
         quarantine_diff_json = NULL,
         updated_at = now()
     WHERE id = $1`,
    [run.id, nextSeq],
  );

  const queueMode: QueueMode = run.is_shadow ? "shadow" : "live";
  await client.query(
    `INSERT INTO chronograph.task_queue (
       tenant_id, namespace, queue_name, queue_mode, task_type,
       run_id, payload_json, status, trace_context
     ) VALUES ($1, $2, $3, $4, 'WORKFLOW_TURN', $5, '{}'::jsonb, 'PENDING', $6::jsonb)
     ON CONFLICT DO NOTHING`,
    [
      run.tenant_id,
      run.namespace,
      run.queue_name,
      queueMode,
      run.id,
      opts.traceContext ? JSON.stringify(opts.traceContext) : null,
    ],
  );

  return { unquarantined: true, queueName: run.queue_name, queueMode, tenantId: run.tenant_id };
}
