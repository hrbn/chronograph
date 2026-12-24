import type { FastifyInstance } from "fastify";
import type pg from "pg";
import {
  assertRunInWorkerScope,
  claimTaskBatch,
  completeActivityTask,
  completeWorkflowTurn,
  failTask,
  heartbeatTask,
  listRunEvents,
  releaseTask,
  withTenantTx,
  type WorkerScope,
} from "@hrbn/chronograph-db";
import {
  ClaimTasksRequestSchema,
  CompleteTaskRequestSchema,
  FailTaskRequestSchema,
  HeartbeatTaskRequestSchema,
  isUuid,
  jsonUtf8ByteLength,
  MAX_PAYLOAD_UTF8_BYTES,
  ReleaseTaskRequestSchema,
  type CompleteTaskRequest,
  type FailTaskRequest,
} from "@hrbn/chronograph-protocol";
import type { ChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import type { WorkerAuthVerifier, WorkerPrincipal } from "../plugins/worker-auth.js";
import type { WakeupBus } from "../services/wakeup.js";

export type { WakeupBus };

const SOFT_HISTORY_WARNING_EVENTS = 1_000;

const ALLOWED_DEAD_LETTER_ERROR_CLASSES = new Set([
  "ACTIVITY_ERROR",
  "ACTIVITY_FAILURE",
  "ACTIVITY_TIMEOUT",
  "APPROVAL_EXPIRED",
  "LEASE_EXPIRED_EXHAUSTED",
  "NON_DETERMINISM",
  "NON_RETRYABLE",
  "PAYLOAD_TOO_LARGE",
  "SIGNAL_TIMEOUT",
  "TASK_FAILED",
  "UNMOCKED_SHADOW_ACTIVITY",
  "WORKFLOW_ERROR",
]);

function normalizeDeadLetterErrorClass(rawCode: string | undefined): string {
  const normalized = (rawCode ?? "").trim().toUpperCase();
  return ALLOWED_DEAD_LETTER_ERROR_CLASSES.has(normalized) ? normalized : "TASK_FAILED";
}

function findOversizedCompletePayload(body: CompleteTaskRequest): { field: string; bytes: number } | null {
  if (body.taskType === "ACTIVITY") {
    const bytes = jsonUtf8ByteLength(body.output);
    return bytes > MAX_PAYLOAD_UTF8_BYTES ? { field: "output", bytes } : null;
  }
  if (body.output !== undefined) {
    const bytes = jsonUtf8ByteLength(body.output);
    if (bytes > MAX_PAYLOAD_UTF8_BYTES) return { field: "output", bytes };
  }
  if (body.nextInput !== undefined) {
    const bytes = jsonUtf8ByteLength(body.nextInput);
    if (bytes > MAX_PAYLOAD_UTF8_BYTES) return { field: "nextInput", bytes };
  }
  if (body.error !== undefined) {
    const bytes = jsonUtf8ByteLength(body.error);
    if (bytes > MAX_PAYLOAD_UTF8_BYTES) return { field: "error", bytes };
  }
  if (body.quarantineDiff !== undefined) {
    const bytes = jsonUtf8ByteLength(body.quarantineDiff);
    if (bytes > MAX_PAYLOAD_UTF8_BYTES) return { field: "quarantineDiff", bytes };
  }
  for (let i = 0; i < body.commands.length; i++) {
    const cmd = body.commands[i]!;
    if (cmd.type === "SCHEDULE_ACTIVITY") {
      const bytes = jsonUtf8ByteLength(cmd.input);
      if (bytes > MAX_PAYLOAD_UTF8_BYTES) return { field: `commands[${i}].input`, bytes };
    } else if (cmd.type === "REQUEST_APPROVAL") {
      const bytes = jsonUtf8ByteLength(cmd.payload);
      if (bytes > MAX_PAYLOAD_UTF8_BYTES) return { field: `commands[${i}].payload`, bytes };
    }
  }
  return null;
}

function findOversizedFailPayload(body: FailTaskRequest): { field: string; bytes: number } | null {
  const bytes = jsonUtf8ByteLength(body.error);
  return bytes > MAX_PAYLOAD_UTF8_BYTES ? { field: "error", bytes } : null;
}

function toWorkerScope(principal: WorkerPrincipal): WorkerScope {
  return {
    namespace: principal.namespace,
    allowedQueues: principal.queues,
    queueMode: principal.queueMode,
  };
}

export function registerWorkerRpcRoutes(
  app: FastifyInstance,
  deps: {
    apiPool: pg.Pool;
    verifyWorker: WorkerAuthVerifier;
    wakeupBus: WakeupBus;
    metrics: ChronographMetrics;
  },
): void {
  const requireWorker = async (
    req: Parameters<WorkerAuthVerifier>[0],
    reply: { code: (n: number) => unknown; send: (b: unknown) => unknown },
  ): Promise<WorkerPrincipal | null> => {
    const principal = await deps.verifyWorker(req);
    if (!principal) {
      deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "INVALID_WORKER_TOKEN" });
      reply.code(401);
      reply.send({ error: "Unauthorized worker token" });
      return null;
    }
    return principal;
  };

  app.post("/v1/worker/tasks/claim", async (req, reply) => {
    const principal = await requireWorker(req, reply);
    if (!principal) return;

    const parsed = ClaimTasksRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid claim payload", issues: parsed.error.issues });
    }
    const body = parsed.data;

    if (!principal.queues.includes(body.queueName)) {
      deps.metrics.authFailuresTotal.inc({ status: "403", error_class: "QUEUE_NOT_PERMITTED" });
      return reply.code(403).send({ error: `Worker is not authorized for queue "${body.queueName}"` });
    }

    const tryClaim = () =>
      withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        claimTaskBatch(c, {
          tenantId: principal.tenantId,
          namespace: principal.namespace,
          queueName: body.queueName,
          queueMode: principal.queueMode,
          taskType: body.taskType,
          limit: body.limit,
          leaseDurationMs: body.leaseDurationMs,
          workerId: body.workerId,
        }),
      );

    // Subscribe to Redis queue channel BEFORE claiming when long-polling so zero wake-ups are
    // missed between an empty claim and entering the wait state (zero PG connections held while waiting).
    let tasks = [];
    if (body.waitMs <= 0) {
      tasks = await tryClaim();
    } else {
      const wakeKey = {
        tenantId: principal.tenantId,
        queueName: body.queueName,
        queueMode: principal.queueMode,
        taskType: body.taskType,
      };
      const prepared = await deps.wakeupBus.prepareWait(wakeKey);
      try {
        tasks = await tryClaim();
        const deadline = Date.now() + body.waitMs;
        while (tasks.length === 0 && Date.now() < deadline) {
          const remaining = deadline - Date.now();
          await prepared.wait(remaining);
          tasks = await tryClaim();
        }
      } finally {
        prepared.cancel();
      }
    }

    for (const task of tasks) {
      if (task.scheduledAt && task.serverNow) {
        const lagSeconds = Math.max(
          0,
          (new Date(task.serverNow).getTime() - new Date(task.scheduledAt).getTime()) / 1000,
        );
        deps.metrics.scheduleToStartSeconds.observe(
          { queue_name: task.queueName, task_type: task.taskType },
          lagSeconds,
        );
      }
    }

    return { tasks };
  });

  app.get<{ Params: { id: string }; Querystring: { after_seq?: string } }>(
    "/v1/worker/runs/:id/events",
    async (req, reply) => {
      const principal = await requireWorker(req, reply);
      if (!principal) return;
      if (!isUuid(req.params.id)) {
        return reply.code(400).send({ error: "Invalid run ID format" });
      }
      const afterSeq = req.query.after_seq ? Number(req.query.after_seq) : 0;
      const scope = toWorkerScope(principal);
      const t0 = performance.now();
      const result = await withTenantTx(deps.apiPool, principal.tenantId, async (c) => {
        const check = await assertRunInWorkerScope(c, req.params.id, scope);
        if (!check.ok) return check;
        const events = await listRunEvents(c, req.params.id, Number.isFinite(afterSeq) ? afterSeq : 0);
        return { ok: true as const, workflowName: check.workflowName, events };
      });
      if (!result.ok) {
        if (result.reason === "FORBIDDEN") {
          deps.metrics.authFailuresTotal.inc({ status: "403", error_class: "WORKER_SCOPE_MISMATCH" });
          return reply.code(403).send({ error: "Worker token is not authorized to read events for this run" });
        }
        return reply.code(404).send({ error: "Run not found" });
      }
      deps.metrics.replayDurationSeconds.observe({ phase: "db_fetch" }, (performance.now() - t0) / 1000);
      deps.metrics.historyEventsCount.observe(
        { workflow_name: result.workflowName },
        result.events.length,
      );
      if (result.events.length >= SOFT_HISTORY_WARNING_EVENTS) {
        req.log.warn(
          {
            runId: req.params.id,
            workflowName: result.workflowName,
            eventCount: result.events.length,
          },
          "Workflow history depth exceeded 1,000 events; consider ctx.continueAsNew()",
        );
      }
      return { runId: req.params.id, events: result.events };
    },
  );

  app.post<{ Params: { id: string } }>("/v1/worker/tasks/:id/heartbeat", async (req, reply) => {
    const principal = await requireWorker(req, reply);
    if (!principal) return;
    const parsed = HeartbeatTaskRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid heartbeat payload" });
    }
    const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      heartbeatTask(c, {
        taskId: req.params.id,
        fenceToken: parsed.data.fenceToken,
        leaseDurationMs: parsed.data.leaseDurationMs,
        scope: toWorkerScope(principal),
      }),
    );
    if (!res.ok) {
      deps.metrics.fenceRejectionsTotal.inc({ task_type: "ACTIVITY" });
      return reply.code(409).send({ error: "Lease lost or stale fence_token" });
    }
    return { ok: true, cancelled: res.cancelled, leasedUntil: res.leasedUntil };
  });

  app.post<{ Params: { id: string } }>("/v1/worker/tasks/:id/complete", async (req, reply) => {
    const principal = await requireWorker(req, reply);
    if (!principal) return;
    const parsed = CompleteTaskRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid complete payload", issues: parsed.error.issues });
    }

    const body = parsed.data;
    const oversized = findOversizedCompletePayload(body);
    if (oversized) {
      return reply.code(413).send({
        error: `Payload field "${oversized.field}" (${oversized.bytes} UTF-8 bytes) exceeds maximum allowed ${MAX_PAYLOAD_UTF8_BYTES} bytes`,
        code: "PAYLOAD_TOO_LARGE",
      });
    }

    const scope = toWorkerScope(principal);
    if (body.taskType === "ACTIVITY") {
      const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        completeActivityTask(c, req.params.id, body, scope),
      );
      if (!res.ok) {
        if (res.conflict === "FORBIDDEN") {
          deps.metrics.authFailuresTotal.inc({ status: "403", error_class: "WORKER_SCOPE_MISMATCH" });
          return reply.code(403).send({ error: "Worker token is not authorized for this task's queue or mode" });
        }
        if (res.conflict === "FENCE_MISMATCH") {
          deps.metrics.fenceRejectionsTotal.inc({ task_type: "ACTIVITY" });
        }
        return reply.code(409).send({ error: res.conflict ?? "Conflict" });
      }
      deps.metrics.transitionsTotal.inc({
        workflow_name: res.workflowName ?? "unknown",
        status: "ACTIVITY_COMPLETED",
      });
      deps.wakeupBus.notifyRunCommitted({
        tenantId: principal.tenantId,
        ...(res.runId !== undefined ? { runId: res.runId } : {}),
        ...(res.lastSeq !== undefined ? { lastSeq: res.lastSeq } : {}),
        wakeups: res.wakeups,
      });
      return { ok: true };
    }

    const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      completeWorkflowTurn(c, req.params.id, body, scope),
    );
    deps.wakeupBus.notifyRunCommitted({
      tenantId: principal.tenantId,
      ...(res.runId !== undefined ? { runId: res.runId } : {}),
      ...(res.lastSeq !== undefined ? { lastSeq: res.lastSeq } : {}),
      wakeups: res.wakeups,
    });
    if (!res.ok) {
      if (res.conflict === "FORBIDDEN") {
        deps.metrics.authFailuresTotal.inc({ status: "403", error_class: "WORKER_SCOPE_MISMATCH" });
        return reply.code(403).send({ error: "Worker token is not authorized for this task's queue or mode" });
      }
      if (res.conflict === "FENCE_MISMATCH") {
        deps.metrics.fenceRejectionsTotal.inc({ task_type: "WORKFLOW_TURN" });
      }
      return reply.code(409).send({ error: res.conflict ?? "Conflict" });
    }

    const wfName = res.workflowName ?? "unknown";
    deps.metrics.transitionsTotal.inc({ workflow_name: wfName, status: body.outcome });
    if (body.outcome === "QUARANTINE") {
      deps.metrics.nondeterminismQuarantinesTotal.inc({ workflow_name: wfName });
    }
    return { ok: true, ...(res.nextRunId !== undefined ? { nextRunId: res.nextRunId } : {}) };
  });

  app.post<{ Params: { id: string } }>("/v1/worker/tasks/:id/fail", async (req, reply) => {
    const principal = await requireWorker(req, reply);
    if (!principal) return;
    const parsed = FailTaskRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid fail payload" });
    }
    const oversized = findOversizedFailPayload(parsed.data);
    if (oversized) {
      return reply.code(413).send({
        error: `Payload field "${oversized.field}" (${oversized.bytes} UTF-8 bytes) exceeds maximum allowed ${MAX_PAYLOAD_UTF8_BYTES} bytes`,
        code: "PAYLOAD_TOO_LARGE",
      });
    }
    const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      failTask(c, req.params.id, parsed.data, toWorkerScope(principal)),
    );
    if (!res.ok) {
      if (res.conflict === "FORBIDDEN") {
        deps.metrics.authFailuresTotal.inc({ status: "403", error_class: "WORKER_SCOPE_MISMATCH" });
        return reply.code(403).send({ error: "Worker token is not authorized for this task's queue or mode" });
      }
      return reply.code(409).send({ error: "Lease lost or stale fence_token" });
    }
    if (res.deadLettered) {
      deps.metrics.deadLetterTasksTotal.inc({
        queue_name: res.queueName ?? "default",
        task_type: res.taskType ?? "ACTIVITY",
        error_class: normalizeDeadLetterErrorClass(parsed.data.error.code),
      });
    }
    if (res.retryWakeup && res.retryAfterMs !== undefined) {
      const retryWakeup = res.retryWakeup;
      const timer = setTimeout(() => {
        deps.wakeupBus.publish([retryWakeup]);
      }, res.retryAfterMs);
      timer.unref?.();
    }
    deps.wakeupBus.notifyRunCommitted({
      tenantId: principal.tenantId,
      ...(res.runId !== undefined ? { runId: res.runId } : {}),
      ...(res.lastSeq !== undefined ? { lastSeq: res.lastSeq } : {}),
      wakeups: res.wakeups,
    });
    return { ok: true, deadLettered: res.deadLettered };
  });

  app.post<{ Params: { id: string } }>("/v1/worker/tasks/:id/release", async (req, reply) => {
    const principal = await requireWorker(req, reply);
    if (!principal) return;
    const parsed = ReleaseTaskRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid release payload" });
    }
    const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      releaseTask(c, {
        taskId: req.params.id,
        fenceToken: parsed.data.fenceToken,
        scope: toWorkerScope(principal),
      }),
    );
    if (!res.released) {
      return reply.code(409).send({ error: "Lease lost or stale fence_token" });
    }
    if (res.wakeup) deps.wakeupBus.publish([res.wakeup]);
    return { ok: true };
  });
}
