import type pg from "pg";
import type { EncodedPayload, MockOverridesMap, OverrideMeta, TraceContext } from "@chronograph/protocol";
import { appendWorkflowEvent, listRunEvents } from "./events.js";
import type { WakeupHint } from "./tasks.js";

export const MAX_FORK_DEPTH = 16;

export interface CreateForkParams {
  parentRunId: string;
  forkedFromSeq: number;
  actorId: string;
  stepOverride?: EncodedPayload;
  syntheticSignals?: Array<{ signalName: string; payload: EncodedPayload }>;
  activityMocks?: MockOverridesMap;
  reason?: string;
  traceContext?: TraceContext | null;
}

/**
 * Materializes a disjoint copy-on-write shadow fork at a clean step/turn boundary.
 * - Enforces MAX_FORK_DEPTH <= 16.
 * - Filters ancestor segments WHERE from_seq <= clampSeq (preventing inverted ranges on fork-of-a-fork).
 * - Clamps ancestor segments to forkedFromSeq - 1 when overriding step k, writing a standard child
 *   completion event at seq = k with overrideMeta so segments remain strictly disjoint.
 * - Isolates shadow workflow_id = "shadow:<childRunId>" so shadow runs never steal live pending_signals.
 */
export async function createShadowFork(
  client: pg.PoolClient,
  params: CreateForkParams,
): Promise<{ runId: string; lastSeq: number; wakeup: WakeupHint }> {
  const parentRes = await client.query<{
    id: string;
    tenant_id: string;
    namespace: string;
    workflow_name: string;
    queue_name: string;
    input_json: unknown;
    last_seq: number;
  }>(
    `SELECT id, tenant_id, namespace, workflow_name, queue_name, input_json, last_seq
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [params.parentRunId],
  );
  const parent = parentRes.rows[0];
  if (!parent) {
    throw new Error(`Parent run ${params.parentRunId} not found`);
  }
  if (params.forkedFromSeq < 1 || params.forkedFromSeq > parent.last_seq) {
    throw new Error(`forkedFromSeq=${params.forkedFromSeq} out of bounds (1..${parent.last_seq})`);
  }

  const segRes = await client.query<{
    ordinal: number;
    source_run_id: string;
    from_seq: number;
    to_seq: number;
  }>(
    `SELECT ordinal, source_run_id, from_seq, to_seq
     FROM chronograph.run_fork_segments
     WHERE run_id = $1
     ORDER BY ordinal ASC`,
    [parent.id],
  );

  const parentSegments =
    segRes.rows.length > 0
      ? segRes.rows
      : [{ ordinal: 0, source_run_id: parent.id, from_seq: 1, to_seq: 2147483647 }];

  if (parentSegments.length >= MAX_FORK_DEPTH) {
    throw new Error(`Maximum fork depth (${MAX_FORK_DEPTH}) exceeded`);
  }

  // Inspect stitched events up to forkedFromSeq to verify override target if requested
  const prefixEvents = (await listRunEvents(client, parent.id, 0)).filter(
    (e) => e.seq <= params.forkedFromSeq,
  );
  const cutEvent = prefixEvents.find((e) => e.seq === params.forkedFromSeq);
  if (!cutEvent) {
    throw new Error(`Event seq=${params.forkedFromSeq} not found in run ${parent.id}`);
  }
  if (params.stepOverride && cutEvent.eventType !== "ACTIVITY_COMPLETED") {
    throw new Error(
      `stepOverride requires an ACTIVITY_COMPLETED event at forkedFromSeq=${params.forkedFromSeq} (got ${cutEvent.eventType})`,
    );
  }

  const clampSeq = params.stepOverride ? params.forkedFromSeq - 1 : params.forkedFromSeq;
  const retainedSegments = parentSegments
    .filter((s) => s.from_seq <= clampSeq)
    .map((s) => ({
      sourceRunId: s.source_run_id,
      fromSeq: s.from_seq,
      toSeq: Math.min(s.to_seq, clampSeq),
    }));

  const syntheticCount = params.syntheticSignals?.length ?? 0;
  const initialLastSeq = params.forkedFromSeq + syntheticCount;

  const childRes = await client.query<{ id: string }>(
    `INSERT INTO chronograph.workflow_runs (
       workflow_id, tenant_id, namespace, workflow_name, queue_name,
       status, parent_run_id, forked_from_seq, is_shadow, mock_overrides_json,
       last_seq, input_json, trace_context
     ) VALUES (
       'shadow:' || gen_random_uuid()::text, $1, $2, $3, $4,
       'RUNNING', $5, $6, true, $7::jsonb,
       $8, $9::jsonb, $10::jsonb
     )
     RETURNING id`,
    [
      parent.tenant_id,
      parent.namespace,
      parent.workflow_name,
      parent.queue_name,
      parent.id,
      params.forkedFromSeq,
      JSON.stringify(params.activityMocks ?? {}),
      initialLastSeq,
      JSON.stringify(parent.input_json),
      params.traceContext ? JSON.stringify(params.traceContext) : null,
    ],
  );
  const childId = childRes.rows[0]!.id;

  // Normalize shadow workflow_id to match child run id
  await client.query(
    "UPDATE chronograph.workflow_runs SET workflow_id = $2 WHERE id = $1",
    [childId, `shadow:${childId}`],
  );

  // Write disjoint ancestor segments + child segment
  let ordinal = 0;
  for (const seg of retainedSegments) {
    await client.query(
      `INSERT INTO chronograph.run_fork_segments (run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [childId, ordinal, parent.tenant_id, seg.sourceRunId, seg.fromSeq, seg.toSeq],
    );
    ordinal += 1;
  }
  await client.query(
    `INSERT INTO chronograph.run_fork_segments (run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq)
     VALUES ($1, $2, $3, $1, $4, 2147483647)`,
    [childId, ordinal, parent.tenant_id, clampSeq + 1],
  );

  if (params.stepOverride && cutEvent.eventType === "ACTIVITY_COMPLETED") {
    const overrideMeta: OverrideMeta = {
      overriddenByUserId: params.actorId,
      overriddenAt: new Date().toISOString(),
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
    };
    await appendWorkflowEvent(client, {
      runId: childId,
      seq: params.forkedFromSeq,
      tenantId: parent.tenant_id,
      eventType: "ACTIVITY_COMPLETED",
      commandId: cutEvent.commandId,
      scheduledSeq: cutEvent.scheduledSeq,
      payload: {
        activityName: cutEvent.payload.activityName,
        output: params.stepOverride,
        overrideMeta,
      },
      traceContext: params.traceContext ?? null,
    });
  }

  let seq = params.forkedFromSeq;
  for (const sig of params.syntheticSignals ?? []) {
    seq += 1;
    await appendWorkflowEvent(client, {
      runId: childId,
      seq,
      tenantId: parent.tenant_id,
      eventType: "SIGNAL_RECEIVED",
      payload: {
        signalName: sig.signalName,
        idempotencyKey: `synthetic:${childId}:${seq}`,
        payload: sig.payload,
        synthetic: true,
      },
      traceContext: params.traceContext ?? null,
    });
  }

  await client.query(
    `INSERT INTO chronograph.task_queue (
       tenant_id, namespace, queue_name, queue_mode, task_type,
       run_id, payload_json, status, trace_context
     ) VALUES ($1, $2, $3, 'shadow', 'WORKFLOW_TURN', $4, '{}'::jsonb, 'PENDING', $5::jsonb)`,
    [
      parent.tenant_id,
      parent.namespace,
      parent.queue_name,
      childId,
      params.traceContext ? JSON.stringify(params.traceContext) : null,
    ],
  );

  return {
    runId: childId,
    lastSeq: initialLastSeq,
    wakeup: {
      tenantId: parent.tenant_id,
      queueName: parent.queue_name,
      queueMode: "shadow",
      taskType: "WORKFLOW_TURN",
    },
  };
}
