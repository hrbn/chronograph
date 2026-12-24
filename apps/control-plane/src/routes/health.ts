import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { ChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import type { WorkerJwtIssuer } from "../services/jwt-issuer.js";

export function registerHealthRoutes(
  app: FastifyInstance,
  deps: { apiPool: pg.Pool; metrics: ChronographMetrics; jwtIssuer?: WorkerJwtIssuer },
): void {
  app.get("/livez", async () => ({ status: "ok" }));

  // /readyz checks PostgreSQL and active Ed25519 key readiness ONLY — Redis loss stays 200 (degraded fallback)
  app.get("/readyz", async (_req, reply) => {
    try {
      await deps.apiPool.query("SELECT 1");
      if (deps.jwtIssuer && !deps.jwtIssuer.isReady()) {
        return reply.code(503).send({ status: "unready", error: "JWT issuer not ready" });
      }
      return { status: "ready" };
    } catch (err) {
      return reply.code(503).send({ status: "unready", error: String(err) });
    }
  });

  app.get("/metrics", async (_req, reply) => {
    reply.header("content-type", deps.metrics.registry.contentType);
    return deps.metrics.registry.metrics();
  });
}
