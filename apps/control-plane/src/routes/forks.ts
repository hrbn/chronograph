import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { diffWorkflowHistories } from "@hrbn/chronograph-core";
import {
  createShadowFork,
  getWorkflowRun,
  listRunEvents,
  withTenantTx,
} from "@hrbn/chronograph-db";
import {
  coerceEncodedPayload,
  ForkRunRequestSchema,
  ForkValidationError,
  isUuid,
  PayloadTooLargeError,
} from "@hrbn/chronograph-protocol";
import { getTracer, injectTraceContext, withLinkedSpan } from "@hrbn/chronograph-protocol/telemetry";
import {
  ALL_READ_ROLES,
  enforcePrincipal,
  OPERATOR_ROLES,
  type PrincipalResolver,
} from "../plugins/csrf-rbac.js";
import type { WakeupBus } from "../services/wakeup.js";

export interface ForkRoutesDeps {
  apiPool: pg.Pool;
  wakeupBus: WakeupBus;
  resolvePrincipal: PrincipalResolver;
}

export function registerForkRoutes(app: FastifyInstance, deps: ForkRoutesDeps): void {
  app.post<{ Params: { id: string } }>("/v1/runs/:id/fork", async (req, reply) => {
    const principal = await enforcePrincipal(deps.resolvePrincipal, req, reply, OPERATOR_ROLES);
    if (!principal) return;
    if (!isUuid(req.params.id)) {
      return reply.code(400).send({ error: "Invalid parent run ID format" });
    }

    const parsed = ForkRunRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid fork request", issues: parsed.error.issues });
    }
    const body = parsed.data;

    try {
      const result = await withLinkedSpan(
        getTracer("chronograph-control-plane"),
        "chronograph.run.fork",
        {
          attributes: {
            "chronograph.parent_run_id": req.params.id,
            "chronograph.forked_from_seq": body.forkedFromSeq,
          },
        },
        async () => {
          const traceContext = injectTraceContext();
          return withTenantTx(deps.apiPool, principal.tenantId, async (c) => {
            const parent = await getWorkflowRun(c, req.params.id);
            if (!parent) return null;

            return createShadowFork(c, {
              parentRunId: req.params.id,
              forkedFromSeq: body.forkedFromSeq,
              ...(body.overrideSeq !== undefined ? { overrideSeq: body.overrideSeq } : {}),
              actorId: principal.actorId,
              ...(body.stepOverride !== undefined
                ? { stepOverride: coerceEncodedPayload(body.stepOverride) }
                : {}),
              ...(body.syntheticSignals !== undefined
                ? {
                    syntheticSignals: body.syntheticSignals.map((s) => ({
                      signalName: s.signalName,
                      payload: coerceEncodedPayload(s.payload),
                    })),
                  }
                : {}),
              activityMocks: body.activityMocks,
              ...(body.reason !== undefined ? { reason: body.reason } : {}),
              traceContext,
            });
          });
        },
      );

      if (!result) {
        return reply.code(404).send({ error: "Parent run not found" });
      }

      deps.wakeupBus.notifyRunCommitted({
        tenantId: principal.tenantId,
        runId: result.runId,
        lastSeq: result.lastSeq,
        wakeups: [result.wakeup],
      });

      return reply.code(201).send({
        runId: result.runId,
        parentRunId: req.params.id,
        forkedFromSeq: body.forkedFromSeq,
        lastSeq: result.lastSeq,
        isShadow: true,
      });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return reply.code(413).send({ error: err.message, code: err.code });
      }
      if (err instanceof ForkValidationError) {
        return reply.code(400).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  app.get<{ Params: { id: string; otherId: string } }>(
    "/v1/runs/:id/diff/:otherId",
    async (req, reply) => {
      const principal = await enforcePrincipal(deps.resolvePrincipal, req, reply, ALL_READ_ROLES);
      if (!principal) return;
      if (!isUuid(req.params.id) || !isUuid(req.params.otherId)) {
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
