import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { ChronographMetrics } from "@chronograph/protocol/telemetry";

export function registerHealthRoutes(
  app: FastifyInstance,
  deps: { apiPool: pg.Pool; metrics: ChronographMetrics },
): void {
  app.get("/livez", async () => ({ status: "ok" }));

  app.get("/readyz", async (_req, reply) => {
    try {
      await deps.apiPool.query("SELECT 1");
      return { status: "ready" };
    } catch (err) {
      reply.code(503);
      return { status: "unready", error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.get("/metrics", async (_req, reply) => {
    reply.header("content-type", deps.metrics.registry.contentType);
    return deps.metrics.registry.metrics();
  });
}
