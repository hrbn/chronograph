import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { lookupWorkerClient } from "@hrbn/chronograph-db";
import { WorkerTokenRequestSchema } from "@hrbn/chronograph-protocol";
import type { ChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import { verifyWorkerSecret, type WorkerJwtIssuer } from "../services/jwt-issuer.js";

const DUMMY_SECRET_HASH = `scrypt$00000000000000000000000000000000$${"0".repeat(64)}`;

export interface WorkerAuthRoutesDeps {
  apiPool: pg.Pool;
  jwtIssuer: WorkerJwtIssuer;
  metrics: ChronographMetrics;
  tokenTtlSeconds?: number;
}

export function registerWorkerAuthRoutes(
  app: FastifyInstance,
  deps: WorkerAuthRoutesDeps,
): void {
  const ttlSeconds = deps.tokenTtlSeconds ?? 900;

  app.post(
    "/v1/worker/auth/token",
    {
      config: {
        rateLimit: {
          max: 30,
          timeWindow: 60_000,
          allowList: [],
          keyGenerator: (req) => `worker-auth:${req.ip}`,
          errorResponseBuilder: (_req, ctx) => ({
            statusCode: ctx.statusCode,
            error: "Worker token rate limit exceeded",
          }),
        },
      },
    },
    async (req, reply) => {
    const parsed = WorkerTokenRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "WORKER_TOKEN_BAD_REQUEST" });
      return reply.code(400).send({ error: "Invalid worker token request", issues: parsed.error.issues });
    }

    const { clientId, clientSecret, workerBuildId } = parsed.data;
    const client = await lookupWorkerClient(deps.apiPool, clientId);
    const secretValid = await verifyWorkerSecret(clientSecret, client?.secretHash ?? DUMMY_SECRET_HASH);
    if (!client || !secretValid) {
      deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WORKER_INVALID_CREDENTIALS" });
      return reply.code(401).send({ error: "Invalid worker client credentials" });
    }

    const signed = await deps.jwtIssuer.signWorkerToken(
      {
        sub: `worker-client:${client.clientId}`,
        tenantId: client.tenantId,
        namespace: client.namespace,
        queues: client.allowedQueues,
        queueMode: client.allowedQueueMode,
        workerBuildId,
      },
      ttlSeconds,
    );

    return {
      accessToken: signed.accessToken,
      tokenType: "Bearer" as const,
      expiresInSeconds: signed.expiresIn,
      expiresAt: signed.expiresAt,
      kid: deps.jwtIssuer.activeKid,
    };
  });
}
