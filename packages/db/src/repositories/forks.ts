import type pg from "pg";
import type {
  EncodedPayload,
  MockOverridesMap,
  OverrideMeta,
  TraceContext,
  WorkflowEvent,
  WorkflowEventType,
} from "@chronograph/protocol";
import { appendWorkflowEvent, listRunEvents } from "./events.js";
import type { WakeupHint } from "./tasks.js";

export const MAX_FORK_DEPTH = 16;

const CLEAN_FORK_BOUNDARY_EVENTS = new Set<WorkflowEventType>([
  "WORKFLOW_STARTED",
  "WORKFLOW_TURN_COMPLETED",
  "ACTIVITY_COMPLETED",
  "TIMER_FIRED",
  "SIGNAL_RECEIVED",
  "APPROVAL_RESOLVED",
]);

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

export function findOpenCommandsAtPrefix(events: WorkflowEvent[]): string[] {
  const open = new Set<string>();
  for (const event of events) {
    if (!event.commandId) continue;
    switch (event.eventType) {
      case "ACTIVITY_SCHEDULED":
      case "TIMER_STARTED":
      case "APPROVAL_REQUESTED":
        open.add(event.commandId);
        break;
      case "ACTIVITY_COMPLETED":
      case "ACTIVITY_FAILED":
      case "ACTIVITY_CANCEL_REQUESTED":
      case "TIMER_FIRED":
      case "TIMER_CANCELED":
      case "SIGNAL_TIMED_OUT":
      case "APPROVAL_RESOLVED":
      case "APPROVAL_EXPIRED":
        open.delete(event.commandId);
        break;
      default:
        break;
    }
  }
  return [...open];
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

  // Inspect stitched events up to forkedFromSeq to verify clean boundary and zero open commands
  const prefixEvents = (await listRunEvents(client, parent.id, 0)).filter(
    (e) => e.seq <= params.forkedFromSeq,
  );
  const cutEvent = prefixEvents.find((e) => e.seq === params.forkedFromSeq);
  if (!cutEvent) {
    throw new Error(`Event seq=${params.forkedFromSeq} not found in run ${parent.id}`);
  }
  if (!CLEAN_FORK_BOUNDARY_EVENTS.has(cutEvent.eventType)) {
    throw new Error(
      `Clean turn/step boundary required for fork at seq=${params.forkedFromSeq} (got ${cutEvent.eventType})`,
    );
  }
  const openCommands = findOpenCommandsAtPrefix(prefixEvents);
  if (openCommands.length > 0) {
    throw new Error(
      `Cannot fork at seq=${params.forkedFromSeq} while ${openCommands.length} command(s) remain open (${openCommands.slice(0, 3).join(", ")})`,
    );
  }

  const targetOverrideSeq = params.stepOverride
    ? (params.overrideSeq ?? params.forkedFromSeq)
    : undefined;
  let overrideEvent: WorkflowEvent | undefined;
  if (params.stepOverride && targetOverrideSeq !== undefined) {
    if (targetOverrideSeq < 1 || targetOverrideSeq > params.forkedFromSeq) {
      throw new Error(
        `overrideSeq=${targetOverrideSeq} must be between 1 and forkedFromSeq=${params.forkedFromSeq}`,
      );
    }
    overrideEvent = prefixEvents.find((e) => e.seq === targetOverrideSeq);
    if (!overrideEvent || overrideEvent.eventType !== "ACTIVITY_COMPLETED") {
      throw new Error(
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
        toSeq: 2147483647,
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
        toSeq: 2147483647,
      });
    }
  } else {
    childSegments.push(...sliceSegmentsRange(parentSegments, 1, params.forkedFromSeq));
    childSegments.push({
      sourceRunId: childId,
      fromSeq: params.forkedFromSeq + 1,
      toSeq: 2147483647,
    });
  }

  if (childSegments.length > MAX_FORK_DEPTH) {
    throw new Error(`Maximum fork depth (${MAX_FORK_DEPTH}) exceeded`);
  }

  for (let ordinal = 0; ordinal < childSegments.length; ordinal++) {
    const seg = childSegments[ordinal]!;
    await client.query(
      `INSERT INTO chronograph.run_fork_segments (run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [childId, ordinal, parent.tenant_id, seg.sourceRunId, seg.fromSeq, seg.toSeq],
    );
  }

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
      runId: childId,
    },
  };
}
