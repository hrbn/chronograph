import type pg from "pg";
import {
  CLEAN_FORK_BOUNDARY_EVENTS,
  findOpenCommandsAtPrefix,
  ForkValidationError,
  MAX_OPEN_SEQ,
  type EncodedPayload,
  type MockOverridesMap,
  type OverrideMeta,
  type TraceContext,
  type WorkflowEvent,
} from "@hrbn/chronograph-protocol";
import { appendWorkflowEvent, listRunEvents } from "./events.js";
import { enqueueCoalescedWorkflowTurn, type WakeupHint } from "./run-lifecycle.js";

export const MAX_FORK_DEPTH = 16;
export { findOpenCommandsAtPrefix };

export interface CreateForkParams {
  parentRunId: string;
  forkedFromSeq: number;
  overrideSeq?: number;
  actorId: string;
  stepOverride?: EncodedPayload;
  syntheticSignals?: Array<{ signalName: string; payload: EncodedPayload }>;
  activityMocks?: MockOverridesMap;
  reason?: string;
  traceContext?: TraceContext | null;
}

interface ForkSegmentSpec {
  sourceRunId: string;
  fromSeq: number;
  toSeq: number;
}

function sliceSegmentsRange(
  segments: Array<{ source_run_id: string; from_seq: number; to_seq: number }>,
  rangeStart: number,
  rangeEnd: number,
): ForkSegmentSpec[] {
  if (rangeStart > rangeEnd) return [];
  const out: ForkSegmentSpec[] = [];
  for (const seg of segments) {
    const start = Math.max(seg.from_seq, rangeStart);
    const end = Math.min(seg.to_seq, rangeEnd);
    if (start <= end) {
      out.push({ sourceRunId: seg.source_run_id, fromSeq: start, toSeq: end });
    }
  }
  return out;
}

/**
 * Materializes a disjoint copy-on-write shadow fork at a clean turn/step boundary with zero open commands.
 * - Enforces MAX_FORK_DEPTH <= 16.
 * - Enforces clean turn/step completion boundaries and zero open commands at `forkedFromSeq`.
 * - Supports overriding `overrideSeq <= forkedFromSeq` (defaulting to `forkedFromSeq`) using strictly
 *   disjoint CoW segments (splitting around `overrideSeq` when overriding an activity inside `ctx.all`).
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
    throw new ForkValidationError(`Parent run ${params.parentRunId} not found`);
  }
  if (params.forkedFromSeq < 1 || params.forkedFromSeq > parent.last_seq) {
    throw new ForkValidationError(
      `forkedFromSeq=${params.forkedFromSeq} out of bounds (1..${parent.last_seq})`,
    );
  }

  // Enforce true ancestor fork depth <= MAX_FORK_DEPTH (root = depth 0; child depth = parentDepth + 1)
  const depthRes = await client.query<{ depth: number }>(
    `WITH RECURSIVE lineage AS (
       SELECT id, parent_run_id, 0 AS depth
       FROM chronograph.workflow_runs
       WHERE id = $1
       UNION ALL
       SELECT r.id, r.parent_run_id, l.depth + 1
       FROM chronograph.workflow_runs r
       JOIN lineage l ON r.id = l.parent_run_id
       WHERE l.depth <= $2
     )
     SELECT COALESCE(MAX(depth), 0)::int AS depth FROM lineage`,
    [parent.id, MAX_FORK_DEPTH],
  );
  const parentDepth = depthRes.rows[0]?.depth ?? 0;
  if (parentDepth + 1 > MAX_FORK_DEPTH) {
    throw new ForkValidationError(`Maximum fork depth (${MAX_FORK_DEPTH}) exceeded`);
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
      : [{ ordinal: 0, source_run_id: parent.id, from_seq: 1, to_seq: MAX_OPEN_SEQ }];

  // Inspect stitched events up to forkedFromSeq to verify clean boundary and zero open commands
  const prefixEvents = (await listRunEvents(client, parent.id, 0)).filter(
    (e) => e.seq <= params.forkedFromSeq,
  );
  const cutEvent = prefixEvents.find((e) => e.seq === params.forkedFromSeq);
  if (!cutEvent) {
    throw new ForkValidationError(`Event seq=${params.forkedFromSeq} not found in run ${parent.id}`);
  }
  if (!CLEAN_FORK_BOUNDARY_EVENTS.has(cutEvent.eventType)) {
    throw new ForkValidationError(
      `Clean turn/step boundary required for fork at seq=${params.forkedFromSeq} (got ${cutEvent.eventType})`,
    );
  }
  const openCommands = findOpenCommandsAtPrefix(prefixEvents);
  if (openCommands.length > 0) {
    throw new ForkValidationError(
      `Cannot fork at seq=${params.forkedFromSeq} while ${openCommands.length} command(s) remain open (${openCommands.slice(0, 3).join(", ")})`,
    );
  }

  const targetOverrideSeq = params.stepOverride
    ? (params.overrideSeq ?? params.forkedFromSeq)
    : undefined;
  let overrideEvent: WorkflowEvent | undefined;
  if (params.stepOverride && targetOverrideSeq !== undefined) {
    if (targetOverrideSeq < 1 || targetOverrideSeq > params.forkedFromSeq) {
      throw new ForkValidationError(
        `overrideSeq=${targetOverrideSeq} must be between 1 and forkedFromSeq=${params.forkedFromSeq}`,
      );
    }
    overrideEvent = prefixEvents.find((e) => e.seq === targetOverrideSeq);
    if (!overrideEvent || overrideEvent.eventType !== "ACTIVITY_COMPLETED") {
      throw new ForkValidationError(
        `stepOverride requires an ACTIVITY_COMPLETED event at seq=${targetOverrideSeq} (got ${overrideEvent?.eventType ?? "missing"})`,
      );
    }
  }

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

  await client.query(
    "UPDATE chronograph.workflow_runs SET workflow_id = $2 WHERE id = $1",
    [childId, `shadow:${childId}`],
  );

  // Build strictly disjoint CoW segments
  const childSegments: ForkSegmentSpec[] = [];
  if (params.stepOverride && targetOverrideSeq !== undefined) {
    childSegments.push(...sliceSegmentsRange(parentSegments, 1, targetOverrideSeq - 1));
    if (targetOverrideSeq === params.forkedFromSeq) {
      childSegments.push({
        sourceRunId: childId,
        fromSeq: targetOverrideSeq,
        toSeq: MAX_OPEN_SEQ,
      });
    } else {
      childSegments.push({
        sourceRunId: childId,
        fromSeq: targetOverrideSeq,
        toSeq: targetOverrideSeq,
      });
      childSegments.push(
        ...sliceSegmentsRange(parentSegments, targetOverrideSeq + 1, params.forkedFromSeq),
      );
      childSegments.push({
        sourceRunId: childId,
        fromSeq: params.forkedFromSeq + 1,
        toSeq: MAX_OPEN_SEQ,
      });
    }
  } else {
    childSegments.push(...sliceSegmentsRange(parentSegments, 1, params.forkedFromSeq));
    childSegments.push({
      sourceRunId: childId,
      fromSeq: params.forkedFromSeq + 1,
      toSeq: MAX_OPEN_SEQ,
    });
  }

  for (let ordinal = 0; ordinal < childSegments.length; ordinal++) {
    const seg = childSegments[ordinal]!;
    await client.query(
      `INSERT INTO chronograph.run_fork_segments (run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [childId, ordinal, parent.tenant_id, seg.sourceRunId, seg.fromSeq, seg.toSeq],
    );
  }

  // 5. Enqueue initial shadow WORKFLOW_TURN BEFORE appending #6 workflow_events
  await enqueueCoalescedWorkflowTurn(client, {
    id: childId,
    tenantId: parent.tenant_id,
    namespace: parent.namespace,
    queueName: parent.queue_name,
    isShadow: true,
    traceContext: params.traceContext ?? null,
  });

  // 6. Append override and synthetic signal events
  if (params.stepOverride && overrideEvent && overrideEvent.eventType === "ACTIVITY_COMPLETED") {
    const overrideMeta: OverrideMeta = {
      overriddenByUserId: params.actorId,
      overriddenAt: new Date().toISOString(),
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
    };
    await appendWorkflowEvent(client, {
      runId: childId,
      seq: overrideEvent.seq,
      tenantId: parent.tenant_id,
      eventType: "ACTIVITY_COMPLETED",
      commandId: overrideEvent.commandId,
      scheduledSeq: overrideEvent.scheduledSeq,
      payload: {
        activityName: overrideEvent.payload.activityName,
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

  return {
    runId: childId,
    lastSeq: initialLastSeq,
    wakeup: {
      tenantId: parent.tenant_id,
      queueName: parent.queue_name,
      queueMode: "shadow",
      taskType: "WORKFLOW_TURN",
      runId: childId,
    },
  };
}
