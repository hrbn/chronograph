import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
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
import type { ControlPlaneConfig } from "../config.js";
import type { WakeupBus } from "./worker-rpc.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ApiPrincipal {
  tenantId: string;
  actorId: string;
  roles: string[];
}

export type ApiAuthResolver = (
  req: FastifyRequest,
  requiredRoles?: string[],
) => Promise<ApiPrincipal | null>;

export function createDevApiAuthResolver(config: ControlPlaneConfig): ApiAuthResolver {
  return async (req) => {
    const headerTenant = req.headers["x-chronograph-tenant-id"];
    const tenantId =
      typeof headerTenant === "string" && UUID_REGEX.test(headerTenant)
        ? headerTenant
        : config.CHRONOGRAPH_DEV_TENANT_ID;
    if (!tenantId) return null;
    const headerActor = req.headers["x-chronograph-actor-id"];
    const actorId = typeof headerActor === "string" && headerActor.length > 0 ? headerActor : "dev-operator";
    return {
      tenantId,
      actorId,
      roles: ["tenant_admin", "operator", "finance_approver", "viewer"],
    };
  };
}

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
  async function requirePrincipal(
    req: FastifyRequest,
    reply: FastifyReply,
    roles?: string[],
  ): Promise<ApiPrincipal | null> {
    const principal = await deps.resolvePrincipal(req, roles);
    if (!principal) {
      await reply.code(401).send({ error: "Unauthorized" });
      return null;
    }
    return principal;
  }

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

    const res = await deps.apiPool.query<{ run_id: string; outcome: string }>(
      "SELECT run_id, outcome FROM chronograph.start_run_v1($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)",
      [
        principal.tenantId,
        body.namespace,
        body.workflowName,
        workflowId,
        body.queueName,
        body.idempotencyKey ?? null,
        JSON.stringify(encodedInput),
        body.traceContext ? JSON.stringify(body.traceContext) : null,
      ],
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
    return { unquarantined: true };
  });
}
