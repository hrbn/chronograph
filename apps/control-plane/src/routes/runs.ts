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
  defaultPayloadCodec,
  EncodedPayloadSchema,
  TraceContextSchema,
} from "@chronograph/protocol";
import { getTracer, injectTraceContext, withLinkedSpan } from "@chronograph/protocol/telemetry";
import { enforcePrincipal, type PrincipalResolver } from "../plugins/csrf-rbac.js";
import type { WakeupBus } from "../services/wakeup.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ApiAuthResolver = PrincipalResolver;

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
  resolvePrincipal: ApiAuthResolver;
}

export function registerRunsRoutes(app: FastifyInstance, deps: RunsRoutesDeps): void {
  const requirePrincipal = (
    req: Parameters<typeof enforcePrincipal>[1],
    reply: Parameters<typeof enforcePrincipal>[2],
    roles?: string[],
  ) => enforcePrincipal(deps.resolvePrincipal, req, reply, roles);

  app.get("/v1/runs", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, ["viewer", "operator", "finance_approver", "tenant_admin"]);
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
    const principal = await requirePrincipal(req, reply, ["operator", "tenant_admin"]);
    if (!principal) return;
    const parsed = StartRunBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid start run body", issues: parsed.error.issues });
    }

    const body = parsed.data;
    const workflowId = body.workflowId ?? randomUUID();
    const encodedInput = EncodedPayloadSchema.safeParse(body.input).success
      ? body.input
      : defaultPayloadCodec.encode(body.input);

    const res = await withLinkedSpan(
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
        return deps.apiPool.query<{ run_id: string; outcome: string }>(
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
      },
    );
    const row = res.rows[0]!;

    if (row.outcome === "ACTIVE_CONFLICT") {
      return reply.code(409).send({
        error: "An active run already exists for this workflowId",
        runId: row.run_id,
        outcome: row.outcome,
      });
    }

    if (row.outcome === "CREATED") {
      deps.wakeupBus.publish([
        {
          tenantId: principal.tenantId,
          queueName: body.queueName,
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
        },
      ]);
      deps.wakeupBus.publishRunEvent(row.run_id, 1);
      return reply.code(201).send({ runId: row.run_id, outcome: row.outcome });
    }

    return reply.code(200).send({ runId: row.run_id, outcome: row.outcome });
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, ["viewer", "operator", "finance_approver", "tenant_admin"]);
    if (!principal) return;
    if (!UUID_REGEX.test(req.params.id)) {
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
      const principal = await requirePrincipal(req, reply, ["viewer", "operator", "finance_approver", "tenant_admin"]);
      if (!principal) return;
      if (!UUID_REGEX.test(req.params.id)) {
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
    const principal = await requirePrincipal(req, reply, ["operator", "tenant_admin"]);
    if (!principal) return;
    const parsed = SignalRunBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid signal body", issues: parsed.error.issues });
    }

    const body = parsed.data;
    let targetWorkflowId = req.params.id;
    let targetNamespace = body.namespace;
    let targetQueueName: string | null = null;

    if (UUID_REGEX.test(req.params.id)) {
      const run = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        getWorkflowRun(c, req.params.id),
      );
      if (run) {
        targetWorkflowId = run.workflowId;
        targetNamespace = run.namespace;
        targetQueueName = run.queueName;
      }
    }

    const encodedPayload = EncodedPayloadSchema.safeParse(body.payload).success
      ? body.payload
      : defaultPayloadCodec.encode(body.payload);

    const idemKey = body.idempotencyKey ?? randomUUID();
    const res = await deps.apiPool.query<{ signal_id: string; duplicated: boolean }>(
      "SELECT signal_id::text, duplicated FROM chronograph.signal_run_v1($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)",
      [
        principal.tenantId,
        targetNamespace,
        targetWorkflowId,
        body.signalName,
        idemKey,
        JSON.stringify(encodedPayload),
        body.traceContext ? JSON.stringify(body.traceContext) : null,
      ],
    );
    const row = res.rows[0]!;

    if (!row.duplicated && targetQueueName) {
      deps.wakeupBus.publish([
        {
          tenantId: principal.tenantId,
          queueName: targetQueueName,
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
        },
      ]);
    }

    return reply.code(202).send({
      signalId: row.signal_id,
      duplicated: row.duplicated,
    });
  });

  app.post<{ Params: { id: string } }>("/v1/runs/:id/cancel", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, ["operator", "tenant_admin"]);
    if (!principal) return;
    if (!UUID_REGEX.test(req.params.id)) {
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
      }),
    );
    if (res.status === null) {
      return reply.code(404).send({ error: "Run not found" });
    }
    if (!res.canceled) {
      return reply.code(409).send({ error: `Run is already terminal (${res.status})`, status: res.status });
    }
    deps.wakeupBus.publishRunEvent(req.params.id, 0);
    return { canceled: true, status: res.status };
  });

  app.post<{ Params: { id: string } }>("/v1/runs/:id/unquarantine", async (req, reply) => {
    const principal = await requirePrincipal(req, reply, ["operator", "tenant_admin"]);
    if (!principal) return;
    if (!UUID_REGEX.test(req.params.id)) {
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
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
        },
      ]);
    }
    deps.wakeupBus.publishRunEvent(req.params.id, 0);
    return { unquarantined: true };
  });
}
