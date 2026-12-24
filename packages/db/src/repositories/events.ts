import type pg from "pg";
import type { TraceContext, WorkflowEvent } from "@hrbn/chronograph-protocol";

interface EventRow {
  run_id: string;
  seq: number;
  tenant_id: string;
  event_type: string;
  command_id: string | null;
  scheduled_seq: number | null;
  worker_build_id: string | null;
  payload_json: unknown;
  trace_context: TraceContext | null;
  created_at: Date;
}

function mapEventRow(row: EventRow, targetRunId: string): WorkflowEvent {
  return {
    runId: targetRunId,
    seq: row.seq,
    tenantId: row.tenant_id,
    eventType: row.event_type as WorkflowEvent["eventType"],
    commandId: row.command_id,
    scheduledSeq: row.scheduled_seq,
    workerBuildId: row.worker_build_id,
    payload: row.payload_json as never,
    traceContext: row.trace_context,
    createdAt: row.created_at.toISOString(),
  } as WorkflowEvent;
}

/**
 * Reads a run's ordered event history using a single flat indexed range join over
 * disjoint `run_fork_segments` + `workflow_events`.
 */
export async function listRunEvents(
  client: pg.PoolClient,
  runId: string,
  afterSeq = 0,
): Promise<WorkflowEvent[]> {
  const res = await client.query<EventRow>(
    `SELECT e.run_id, e.seq, e.tenant_id, e.event_type, e.command_id,
            e.scheduled_seq, e.worker_build_id, e.payload_json, e.trace_context, e.created_at
     FROM chronograph.run_fork_segments seg
     JOIN chronograph.workflow_events e
       ON e.run_id = seg.source_run_id
      AND e.seq BETWEEN seg.from_seq AND seg.to_seq
     WHERE seg.run_id = $1
       AND e.seq > $2
     ORDER BY e.seq ASC`,
    [runId, afterSeq],
  );
  return res.rows.map((r) => mapEventRow(r, runId));
}

export interface AppendEventInput {
  runId: string;
  seq: number;
  tenantId: string;
  eventType: WorkflowEvent["eventType"];
  commandId?: string | null;
  scheduledSeq?: number | null;
  workerBuildId?: string | null;
  payload: unknown;
  traceContext?: TraceContext | null;
}

export async function appendWorkflowEvent(
  client: pg.PoolClient,
  input: AppendEventInput,
): Promise<void> {
  await client.query(
    `INSERT INTO chronograph.workflow_events (
       run_id, seq, tenant_id, event_type, command_id,
       scheduled_seq, worker_build_id, payload_json, trace_context
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)`,
    [
      input.runId,
      input.seq,
      input.tenantId,
      input.eventType,
      input.commandId ?? null,
      input.scheduledSeq ?? null,
      input.workerBuildId ?? null,
      JSON.stringify(input.payload),
      input.traceContext ? JSON.stringify(input.traceContext) : null,
    ],
  );
}
