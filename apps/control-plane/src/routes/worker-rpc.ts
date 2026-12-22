import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import {
  claimTaskBatch,
  completeActivityTask,
  completeWorkflowTurn,
  failTask,
  heartbeatTask,
  listRunEvents,
  releaseTask,
  withTenantTx,
  type WakeupHint,
} from "@chronograph/db";
import {
  ClaimTasksRequestSchema,
  CompleteTaskRequestSchema,
  FailTaskRequestSchema,
  HeartbeatTaskRequestSchema,
  ReleaseTaskRequestSchema,
} from "@chronograph/protocol";
import type { ChronographMetrics } from "@chronograph/protocol/telemetry";
import type { WorkerAuthVerifier, WorkerPrincipal } from "../plugins/worker-auth.js";

export interface WakeupBus {
  publish(hints: WakeupHint[]): void;
  waitFor(key: string, timeoutMs: number): Promise<void>;
}

export function createInMemoryWakeupBus(): WakeupBus {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(1_000);
  return {
    publish(hints) {
      for (const h of hints) {
        emitter.emit(`${h.tenantId}:${h.queueName}:${h.queueMode}:${h.taskType}`);
      }
    },
    waitFor(key, timeoutMs) {
      if (timeoutMs <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          emitter.off(key, onWake);
          resolve();
        }, timeoutMs);
        timer.unref?.();
        const onWake = () => {
          clearTimeout(timer);
          resolve();
        };
        emitter.once(key, onWake);
      });
    },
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
      deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "invalid_worker_token" });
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
      deps.metrics.authFailuresTotal.inc({ status: "403", error_class: "queue_not_permitted" });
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

    // Zero PostgreSQL connections held while waiting in long-poll
    let tasks = await tryClaim();
    if (tasks.length === 0 && body.waitMs > 0) {
      const wakeKey = `${principal.tenantId}:${body.queueName}:${principal.queueMode}:${body.taskType}`;
      const deadline = Date.now() + body.waitMs;
      while (tasks.length === 0 && Date.now() < deadline) {
        const remaining = Math.min(1_000, deadline - Date.now());
        await deps.wakeupBus.waitFor(wakeKey, remaining);
        tasks = await tryClaim();
      }
    }

    return { tasks };
  });

  app.get<{ Params: { id: string }; Querystring: { after_seq?: string } }>(
    "/v1/worker/runs/:id/events",
    async (req, reply) => {
      const principal = await requireWorker(req, reply);
      if (!principal) return;
      const afterSeq = req.query.after_seq ? Number(req.query.after_seq) : 0;
      const t0 = performance.now();
      const events = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        listRunEvents(c, req.params.id, Number.isFinite(afterSeq) ? afterSeq : 0),
      );
      deps.metrics.replayDurationSeconds.observe({ phase: "db_fetch" }, (performance.now() - t0) / 1000);
      return { runId: req.params.id, events };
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
    if (body.taskType === "ACTIVITY") {
      const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        completeActivityTask(c, req.params.id, body),
      );
      if (!res.ok) {
        deps.metrics.fenceRejectionsTotal.inc({ task_type: "ACTIVITY" });
        return reply.code(409).send({ error: res.conflict ?? "Conflict" });
      }
      deps.wakeupBus.publish(res.wakeups);
      return { ok: true };
    }

    const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      completeWorkflowTurn(c, req.params.id, body),
    );
    deps.wakeupBus.publish(res.wakeups);
    if (!res.ok) {
      if (res.conflict === "FENCE_MISMATCH") {
        deps.metrics.fenceRejectionsTotal.inc({ task_type: "WORKFLOW_TURN" });
      }
      return reply.code(409).send({ error: res.conflict ?? "Conflict" });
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
    const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      failTask(c, req.params.id, parsed.data),
    );
    if (!res.ok) {
      return reply.code(409).send({ error: "Lease lost or stale fence_token" });
    }
    deps.wakeupBus.publish(res.wakeups);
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
      releaseTask(c, { taskId: req.params.id, fenceToken: parsed.data.fenceToken }),
    );
    if (!res.released) {
      return reply.code(409).send({ error: "Lease lost or stale fence_token" });
    }
    if (res.wakeup) deps.wakeupBus.publish([res.wakeup]);
    return { ok: true };
  });
}
