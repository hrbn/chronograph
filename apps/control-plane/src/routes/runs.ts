import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import {
  cancelWorkflowRun,
  getWorkflowRun,
  listRunEvents,
  listWorkflowRuns,
  unquarantineWorkflowRun,
  withTenantTx,
} from "@chronograph/db";
import {
  coerceEncodedPayload,
  isUuid,
  TraceContextSchema,
  type TenantRole,
} from "@chronograph/protocol";
import { getTracer, injectTraceContext, withLinkedSpan } from "@chronograph/protocol/telemetry";
import {
  ALL_READ_ROLES,
  enforcePrincipal,
  OPERATOR_ROLES,
  type PrincipalResolver,
} from "../plugins/csrf-rbac.js";
import type { WakeupBus } from "../services/wakeup.js";

const StartRunBodySchema = z.object({
  workflowName: z.string().min(1),
  workflowId: z.string().min(1).optional(),
  namespace: z.string().min(1).default("default"),
  queueName: z.string().min(1).default("default"),
  idempotencyKey: z.string().min(1).optional(),
  input: z.unknown(),
  traceContext: TraceContextSchema.nullable().optional(),
});

const WorkflowRunStatusSchema = z.enum([
  "RUNNING",
  "SUSPENDED",
  "COMPLETED",
  "FAILED",
  "CANCELED",
  "CONTINUED_AS_NEW",
  "QUARANTINED_NONDETERMINISM",
]);

const ListRunsQuerySchema = z.object({
  namespace: z.string().min(1).optional(),
  status: WorkflowRunStatusSchema.optional(),
  workflowName: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const SignalRunBodySchema = z.object({
  signalName: z.string().min(1),
  namespace: z.string().min(1).default("default"),
  idempotencyKey: z.string().min(1).optional(),
  payload: z.unknown(),
  traceContext: TraceContextSchema.nullable().optional(),
});

const ReasonBodySchema = z.object({
  reason: z.string().min(1).default("Operator action"),
});

export interface RunsRoutesDeps {
  apiPool: pg.Pool;
  wakeupBus: WakeupBus;
  resolvePrincipal: PrincipalResolver;
}

export function registerRunsRoutes(app: FastifyInstance, deps: RunsRoutesDeps): void {
  const requirePrincipal = (
    req: Parameters<typeof enforcePrincipal>[1],
    reply: Parameters<typeof enforcePrincipal>[2],
    roles?: readonly TenantRole[],
  ) => enforcePrincipal(deps.resolvePrincipal, req, reply, roles);

  app.get("/v1/runs", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, ALL_READ_ROLES);
    if (!principal) return;
    const parsed = ListRunsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid query parameters", issues: parsed.error.issues });
    }

    const runs = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      listWorkflowRuns(c, {
        ...(parsed.data.namespace !== undefined ? { namespace: parsed.data.namespace } : {}),
        ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
        ...(parsed.data.workflowName !== undefined ? { workflowName: parsed.data.workflowName } : {}),
        limit: parsed.data.limit,
      }),
    );
    return { runs };
  });

  app.post("/v1/runs", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, OPERATOR_ROLES);
    if (!principal) return;
    const parsed = StartRunBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid start run body", issues: parsed.error.issues });
    }

    const body = parsed.data;
    const workflowId = body.workflowId ?? randomUUID();
    const encodedInput = coerceEncodedPayload(body.input);

    const row = await withLinkedSpan(
      getTracer("chronograph-control-plane"),
      "chronograph.run.start",
      {
        links: [body.traceContext ?? null],
        attributes: {
          "chronograph.workflow_name": body.workflowName,
          "chronograph.queue_name": body.queueName,
        },
      },
      async () => {
        const effectiveTrace = body.traceContext ?? injectTraceContext();
        let lastRow: { run_id: string | null; outcome: string } = {
          run_id: null,
          outcome: "RETRYABLE_CONFLICT",
        };
        for (let attempt = 0; attempt < 3; attempt++) {
          const res = await deps.apiPool.query<{ run_id: string | null; outcome: string }>(
            "SELECT run_id, outcome FROM chronograph.start_run_v1($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)",
            [
              principal.tenantId,
              body.namespace,
              body.workflowName,
              workflowId,
              body.queueName,
              body.idempotencyKey ?? null,
              JSON.stringify(encodedInput),
              effectiveTrace ? JSON.stringify(effectiveTrace) : null,
            ],
          );
          lastRow = res.rows[0]!;
          if (lastRow.outcome !== "RETRYABLE_CONFLICT") break;
          await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
        }
        return lastRow;
      },
    );

    if (row.outcome === "RETRYABLE_CONFLICT") {
      reply.header("retry-after", "1");
      return reply.code(503).send({
        error: "Concurrent start visibility conflict; retry request",
        outcome: row.outcome,
      });
    }

    if (row.outcome === "ACTIVE_CONFLICT") {
      return reply.code(409).send({
        error: "An active run already exists for this workflowId",
        runId: row.run_id,
        outcome: row.outcome,
      });
    }

    if (row.outcome === "CREATED" && row.run_id) {
      deps.wakeupBus.publish([
        {
          tenantId: principal.tenantId,
          queueName: body.queueName,
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
          runId: row.run_id,
        },
      ]);
      deps.wakeupBus.publishRunEvent(row.run_id, 1);
      deps.wakeupBus.publishTenantRunUpdate(principal.tenantId, row.run_id);
      return reply.code(201).send({ runId: row.run_id, outcome: row.outcome });
    }

    return reply.code(200).send({ runId: row.run_id, outcome: row.outcome });
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, ALL_READ_ROLES);
    if (!principal) return;
    if (!isUuid(req.params.id)) {
      return reply.code(400).send({ error: "Invalid run ID format" });
    }

    const run = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      getWorkflowRun(c, req.params.id),
    );
    if (!run) {
      return reply.code(404).send({ error: "Run not found" });
    }
    return run;
  });

  app.get<{ Params: { id: string }; Querystring: { afterSeq?: string } }>(
    "/v1/runs/:id/events",
    async (req, reply) => {
      const principal = await requirePrincipal(req, reply, ALL_READ_ROLES);
      if (!principal) return;
      if (!isUuid(req.params.id)) {
        return reply.code(400).send({ error: "Invalid run ID format" });
      }
      const afterSeq = req.query.afterSeq !== undefined ? Number(req.query.afterSeq) : undefined;
      const result = await withTenantTx(deps.apiPool, principal.tenantId, async (c) => {
        const run = await getWorkflowRun(c, req.params.id);
        if (!run) return null;
        const events = await listRunEvents(
          c,
          req.params.id,
          Number.isFinite(afterSeq) ? afterSeq : undefined,
        );
        return { run, events };
      });
      if (!result) {
        return reply.code(404).send({ error: "Run not found" });
      }
      return { events: result.events };
    },
  );

  app.post<{ Params: { id: string } }>("/v1/runs/:id/signals", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, OPERATOR_ROLES);
    if (!principal) return;
    const parsed = SignalRunBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid signal body", issues: parsed.error.issues });
    }

    const body = parsed.data;
    let targetWorkflowId = req.params.id;
    let targetNamespace = body.namespace;
    let targetQueueName: string | null = null;
    let targetRunId: string | null = null;

    if (isUuid(req.params.id)) {
      const run = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        getWorkflowRun(c, req.params.id),
      );
      if (!run) {
        return reply.code(404).send({ error: "Run not found" });
      }
      targetWorkflowId = run.workflowId;
      targetNamespace = run.namespace;
      targetQueueName = run.queueName;
      targetRunId = run.id;
    }

    const encodedPayload = coerceEncodedPayload(body.payload);
    const idemKey = body.idempotencyKey ?? randomUUID();

    const row = await withLinkedSpan(
      getTracer("chronograph-control-plane"),
      "chronograph.run.signal",
      {
        links: [body.traceContext ?? null],
        attributes: {
          "chronograph.workflow_id": targetWorkflowId,
          "chronograph.signal_name": body.signalName,
        },
      },
      async () => {
        const effectiveTrace = body.traceContext ?? injectTraceContext();
        const res = await deps.apiPool.query<{ signal_id: string; duplicated: boolean }>(
          "SELECT signal_id::text, duplicated FROM chronograph.signal_run_v1($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)",
          [
            principal.tenantId,
            targetNamespace,
            targetWorkflowId,
            body.signalName,
            idemKey,
            JSON.stringify(encodedPayload),
            effectiveTrace ? JSON.stringify(effectiveTrace) : null,
          ],
        );
        return res.rows[0]!;
      },
    );

    if (!row.duplicated && targetQueueName) {
      deps.wakeupBus.publish([
        {
          tenantId: principal.tenantId,
          queueName: targetQueueName,
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
          ...(targetRunId !== null ? { runId: targetRunId } : {}),
        },
      ]);
      if (targetRunId) {
        deps.wakeupBus.publishRunEvent(targetRunId, 0);
        deps.wakeupBus.publishTenantRunUpdate(principal.tenantId, targetRunId);
      }
    }

    return reply.code(202).send({
      signalId: row.signal_id,
      duplicated: row.duplicated,
    });
  });

  app.post<{ Params: { id: string } }>("/v1/runs/:id/cancel", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, OPERATOR_ROLES);
    if (!principal) return;
    if (!isUuid(req.params.id)) {
      return reply.code(400).send({ error: "Invalid run ID format" });
    }
    const parsed = ReasonBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid cancel body", issues: parsed.error.issues });
    }

    const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      cancelWorkflowRun(c, {
        runId: req.params.id,
        actorId: principal.actorId,
        reason: parsed.data.reason,
        traceContext: injectTraceContext(),
      }),
    );
    if (res.status === null) {
      return reply.code(404).send({ error: "Run not found" });
    }
    if (!res.canceled) {
      return reply.code(409).send({ error: `Run is already terminal (${res.status})`, status: res.status });
    }
    deps.wakeupBus.publishRunEvent(req.params.id, 0);
    deps.wakeupBus.publishTenantRunUpdate(principal.tenantId, req.params.id);
    return { canceled: true, status: res.status };
  });

  app.post<{ Params: { id: string } }>("/v1/runs/:id/unquarantine", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, OPERATOR_ROLES);
    if (!principal) return;
    if (!isUuid(req.params.id)) {
      return reply.code(400).send({ error: "Invalid run ID format" });
    }
    const parsed = ReasonBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid unquarantine body", issues: parsed.error.issues });
    }

    const res = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      unquarantineWorkflowRun(c, {
        runId: req.params.id,
        actorId: principal.actorId,
        reason: parsed.data.reason,
        traceContext: injectTraceContext(),
      }),
    );
    if (!res.unquarantined) {
      return reply.code(409).send({ error: "Run is not in QUARANTINED_NONDETERMINISM status or not found" });
    }
    if (res.tenantId && res.queueName) {
      deps.wakeupBus.publish([
        {
          tenantId: res.tenantId,
          queueName: res.queueName,
          queueMode: res.queueMode ?? "live",
          taskType: "WORKFLOW_TURN",
          runId: req.params.id,
        },
      ]);
    }
    deps.wakeupBus.publishRunEvent(req.params.id, 0);
    deps.wakeupBus.publishTenantRunUpdate(principal.tenantId, req.params.id);
    return { unquarantined: true };
  });
}
