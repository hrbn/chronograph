import type pg from "pg";
import type {
  EncodedPayload,
  QuarantineDiff,
  QueueMode,
  StartRunOutcome,
  TraceContext,
  WorkflowRunStatus,
  WorkflowRunSummary,
} from "@hrbn/chronograph-protocol";
import { appendWorkflowEvent } from "./events.js";
import {
  cleanupOpenRunResources,
  enqueueCoalescedWorkflowTurn,
  toQueueMode,
  toTurnRunRef,
} from "./run-lifecycle.js";

export type PgQueryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

export async function startWorkflowRun(
  db: PgQueryable,
  params: {
    tenantId: string;
    namespace?: string;
    workflowName: string;
    workflowId: string;
    queueName?: string;
    idempotencyKey?: string | null;
    input: EncodedPayload;
    traceContext?: TraceContext | null;
  },
): Promise<{ runId: string | null; outcome: StartRunOutcome }> {
  const res = await db.query<{ run_id: string | null; outcome: StartRunOutcome }>(
    `SELECT run_id, outcome
     FROM chronograph.start_run_v1($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::jsonb, $8::jsonb)`,
    [
      params.tenantId,
      params.namespace ?? "default",
      params.workflowName,
      params.workflowId,
      params.queueName ?? "default",
      params.idempotencyKey ?? null,
      JSON.stringify(params.input),
      params.traceContext ? JSON.stringify(params.traceContext) : null,
    ],
  );
  const row = res.rows[0]!;
  return { runId: row.run_id, outcome: row.outcome };
}

export async function signalWorkflowRun(
  db: PgQueryable,
  params: {
    tenantId: string;
    namespace?: string;
    workflowId: string;
    signalName: string;
    idempotencyKey: string;
    payload: EncodedPayload;
    traceContext?: TraceContext | null;
  },
): Promise<{ signalId: string; duplicated: boolean }> {
  const res = await db.query<{ signal_id: string; duplicated: boolean }>(
    `SELECT signal_id::text AS signal_id, duplicated
     FROM chronograph.signal_run_v1($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::jsonb, $7::jsonb)`,
    [
      params.tenantId,
      params.namespace ?? "default",
      params.workflowId,
      params.signalName,
      params.idempotencyKey,
      JSON.stringify(params.payload),
      params.traceContext ? JSON.stringify(params.traceContext) : null,
    ],
  );
  const row = res.rows[0]!;
  return { signalId: row.signal_id, duplicated: row.duplicated };
}

export async function findActiveLiveRunByWorkflowId(
  client: pg.PoolClient,
  params: { tenantId: string; namespace: string; workflowId: string },
): Promise<{ id: string; queueName: string } | null> {
  const res = await client.query<{ id: string; queue_name: string }>(
    `SELECT id, queue_name FROM chronograph.workflow_runs
     WHERE tenant_id = $1 AND namespace = $2 AND workflow_id = $3
       AND status IN ('RUNNING', 'SUSPENDED') AND is_shadow = false
     LIMIT 1`,
    [params.tenantId, params.namespace, params.workflowId],
  );
  const row = res.rows[0];
  return row ? { id: row.id, queueName: row.queue_name } : null;
}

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

  // 2 -> 3 -> 5: cancel open approvals, timers, and pending/leased tasks
  await cleanupOpenRunResources(client, run.id, `Run canceled: ${opts.reason}`);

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

  // 5. Enqueue coalesced WORKFLOW_TURN BEFORE appending #6 workflow_events
  const queueMode: QueueMode = toQueueMode(run.is_shadow);
  await enqueueCoalescedWorkflowTurn(client, toTurnRunRef(run, opts.traceContext ?? null));

  // 6. Append WORKFLOW_UNQUARANTINED + transition status back to RUNNING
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

  return { unquarantined: true, queueName: run.queue_name, queueMode, tenantId: run.tenant_id };
}
