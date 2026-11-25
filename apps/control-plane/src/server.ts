import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { createPgPool } from "@chronograph/db";
import { createChronographMetrics, type ChronographMetrics } from "@chronograph/protocol/telemetry";
import type { ControlPlaneConfig } from "./config.js";
import { createDevWorkerAuthVerifier, type WorkerAuthVerifier } from "./plugins/worker-auth.js";
import { registerHealthRoutes } from "./routes/health.js";
import {
  createDevApiAuthResolver,
  registerRunsRoutes,
  type ApiAuthResolver,
} from "./routes/runs.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import {
  createInMemoryWakeupBus,
  registerWorkerRpcRoutes,
  type WakeupBus,
} from "./routes/worker-rpc.js";

export interface ControlPlaneServerDeps {
  config: ControlPlaneConfig;
  apiPool?: pg.Pool;
  verifyWorker?: WorkerAuthVerifier;
  resolvePrincipal?: ApiAuthResolver;
  wakeupBus?: WakeupBus;
  metrics?: ChronographMetrics;
}

export async function buildControlPlaneServer(
  deps: ControlPlaneServerDeps,
): Promise<{ app: FastifyInstance; apiPool: pg.Pool; metrics: ChronographMetrics; wakeupBus: WakeupBus }> {
  const apiPool = deps.apiPool ?? createPgPool(deps.config.DATABASE_URL_API, 25);
  const ownsPool = !deps.apiPool;
  const metrics = deps.metrics ?? createChronographMetrics();
  const wakeupBus = deps.wakeupBus ?? createInMemoryWakeupBus();
  const verifyWorker = deps.verifyWorker ?? createDevWorkerAuthVerifier(deps.config);
  const resolvePrincipal = deps.resolvePrincipal ?? createDevApiAuthResolver(deps.config);

  const app = Fastify({
    logger: { level: deps.config.LOG_LEVEL },
  });

  registerHealthRoutes(app, { apiPool, metrics });
  registerWorkerRpcRoutes(app, { apiPool, verifyWorker, wakeupBus, metrics });
  registerWebhookRoutes(app, { apiPool, wakeupBus, metrics });
  registerRunsRoutes(app, { apiPool, wakeupBus, resolvePrincipal });

  if (ownsPool) {
    app.addHook("onClose", async () => {
      await apiPool.end();
    });
  }

  return { app, apiPool, metrics, wakeupBus };
}
