import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { diffWorkflowHistories } from "@chronograph/core";
import {
  createShadowFork,
  getWorkflowRun,
  listRunEvents,
  withTenantTx,
} from "@chronograph/db";
import {
  defaultPayloadCodec,
  EncodedPayloadSchema,
  ForkRunRequestSchema,
  type EncodedPayload,
} from "@chronograph/protocol";
import { enforcePrincipal, type PrincipalResolver } from "../plugins/csrf-rbac.js";
import type { WakeupBus } from "../services/wakeup.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ensureEncoded(value: unknown): EncodedPayload {
  const parsed = EncodedPayloadSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  return defaultPayloadCodec.encode(value);
}

export interface ForkRoutesDeps {
  apiPool: pg.Pool;
  wakeupBus: WakeupBus;
  resolvePrincipal: PrincipalResolver;
}

export function registerForkRoutes(app: FastifyInstance, deps: ForkRoutesDeps): void {
  app.post<{ Params: { id: string } }>("/v1/runs/:id/fork", async (req, reply) => {
    const principal = await enforcePrincipal(deps.resolvePrincipal, req, reply, [
      "operator",
      "tenant_admin",
    ]);
    if (!principal) return;
    if (!UUID_REGEX.test(req.params.id)) {
      return reply.code(400).send({ error: "Invalid parent run ID format" });
    }

    const parsed = ForkRunRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid fork request", issues: parsed.error.issues });
    }
    const body = parsed.data;

    try {
      const result = await withTenantTx(deps.apiPool, principal.tenantId, async (c) => {
        const parent = await getWorkflowRun(c, req.params.id);
        if (!parent) return null;

        return createShadowFork(c, {
          parentRunId: req.params.id,
          forkedFromSeq: body.forkedFromSeq,
          actorId: principal.actorId,
          ...(body.stepOverride !== undefined
            ? { stepOverride: ensureEncoded(body.stepOverride) }
            : {}),
          ...(body.syntheticSignals !== undefined
            ? {
                syntheticSignals: body.syntheticSignals.map((s) => ({
                  signalName: s.signalName,
                  payload: ensureEncoded(s.payload),
                })),
              }
            : {}),
          activityMocks: body.activityMocks,
          ...(body.reason !== undefined ? { reason: body.reason } : {}),
        });
      });

      if (!result) {
        return reply.code(404).send({ error: "Parent run not found" });
      }

      deps.wakeupBus.publish([result.wakeup]);
      deps.wakeupBus.publishRunEvent(result.runId, result.lastSeq);

      return reply.code(201).send({
        runId: result.runId,
        parentRunId: req.params.id,
        forkedFromSeq: body.forkedFromSeq,
        lastSeq: result.lastSeq,
        isShadow: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(400).send({ error: msg });
    }
  });

  app.get<{ Params: { id: string; otherId: string } }>(
    "/v1/runs/:id/diff/:otherId",
    async (req, reply) => {
      const principal = await enforcePrincipal(deps.resolvePrincipal, req, reply, [
        "viewer",
        "operator",
        "finance_approver",
        "tenant_admin",
      ]);
      if (!principal) return;
      if (!UUID_REGEX.test(req.params.id) || !UUID_REGEX.test(req.params.otherId)) {
        return reply.code(400).send({ error: "Invalid run ID format" });
      }

      const data = await withTenantTx(deps.apiPool, principal.tenantId, async (c) => {
        const [leftRun, rightRun] = await Promise.all([
          getWorkflowRun(c, req.params.id),
          getWorkflowRun(c, req.params.otherId),
        ]);
        if (!leftRun || !rightRun) return null;
        const [leftEvents, rightEvents] = await Promise.all([
          listRunEvents(c, req.params.id),
          listRunEvents(c, req.params.otherId),
        ]);
        return { leftRun, rightRun, leftEvents, rightEvents };
      });

      if (!data) {
        return reply.code(404).send({ error: "One or both runs not found" });
      }

      const entries = diffWorkflowHistories(data.leftEvents, data.rightEvents);
      return {
        leftRunId: data.leftRun.id,
        rightRunId: data.rightRun.id,
        leftRun: data.leftRun,
        rightRun: data.rightRun,
        entries,
      };
    },
  );
}
