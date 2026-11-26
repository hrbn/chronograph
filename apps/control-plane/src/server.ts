import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { createPgPool } from "@chronograph/db";
import { createChronographMetrics, type ChronographMetrics } from "@chronograph/protocol/telemetry";
import type { ControlPlaneConfig } from "./config.js";
import {
  createSessionAndRbacResolver,
  type PrincipalResolver,
} from "./plugins/csrf-rbac.js";
import { createWorkerAuthVerifier, type WorkerAuthVerifier } from "./plugins/worker-auth.js";
import { registerApprovalRoutes } from "./routes/approvals.js";
import { registerDemoChaosRoutes, type EcsChaosClient } from "./routes/demo-chaos.js";
import { registerForkRoutes } from "./routes/forks.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerJwksRoutes } from "./routes/jwks.js";
import { registerOidcRoutes } from "./routes/oidc.js";
import { registerRunsRoutes } from "./routes/runs.js";
import { registerSseRoutes } from "./routes/sse.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import { registerWorkerAuthRoutes } from "./routes/worker-auth.js";
import { registerWorkerRpcRoutes } from "./routes/worker-rpc.js";
import { createWorkerJwtIssuer, type WorkerJwtIssuer } from "./services/jwt-issuer.js";
import { RedisCoordinator } from "./services/redis.js";
import { createWakeupBus, type WakeupBus } from "./services/wakeup.js";
import { WebAuthnService } from "./services/webauthn.js";

export interface ControlPlaneServerDeps {
  config: ControlPlaneConfig;
  apiPool?: pg.Pool;
  redis?: RedisCoordinator;
  jwtIssuer?: WorkerJwtIssuer;
  verifyWorker?: WorkerAuthVerifier;
  resolvePrincipal?: PrincipalResolver;
  ecsClient?: EcsChaosClient;
  wakeupBus?: WakeupBus;
  metrics?: ChronographMetrics;
  sseHeartbeatIntervalMs?: number;
  sseDegradedPollIntervalMs?: number;
}

export async function buildControlPlaneServer(deps: ControlPlaneServerDeps): Promise<{
  app: FastifyInstance;
  apiPool: pg.Pool;
  redis: RedisCoordinator;
  jwtIssuer: WorkerJwtIssuer;
  metrics: ChronographMetrics;
  wakeupBus: WakeupBus;
}> {
  const apiPool = deps.apiPool ?? createPgPool(deps.config.DATABASE_URL_API, 25);
  const ownsPool = !deps.apiPool;
  const metrics = deps.metrics ?? createChronographMetrics();

  const redis =
    deps.redis ??
    new RedisCoordinator({
      ...(deps.config.REDIS_URL !== undefined ? { redisUrl: deps.config.REDIS_URL } : {}),
      metrics,
    });
  const ownsRedis = !deps.redis;
  if (ownsRedis && redis.isConfigured()) {
    await redis.connect();
  }

  const jwtIssuer =
    deps.jwtIssuer ??
    (await createWorkerJwtIssuer({
      ...(deps.config.CHRONOGRAPH_JWT_ACTIVE_KEY !== undefined
        ? { activePrivateKeyPem: deps.config.CHRONOGRAPH_JWT_ACTIVE_KEY }
        : {}),
      activeKid: deps.config.CHRONOGRAPH_JWT_ACTIVE_KID,
      ...(deps.config.CHRONOGRAPH_JWT_PREVIOUS_PUBLIC_KEY !== undefined
        ? { previousPublicKeyPem: deps.config.CHRONOGRAPH_JWT_PREVIOUS_PUBLIC_KEY }
        : {}),
      previousKid: deps.config.CHRONOGRAPH_JWT_PREVIOUS_KID,
    }));

  const wakeupBus = deps.wakeupBus ?? createWakeupBus(redis);
  const verifyWorker = deps.verifyWorker ?? createWorkerAuthVerifier(deps.config, jwtIssuer);
  const resolvePrincipal =
    deps.resolvePrincipal ??
    createSessionAndRbacResolver({ config: deps.config, apiPool, metrics });

  const webauthn = new WebAuthnService({
    rpName: deps.config.WEBAUTHN_RP_NAME,
    rpId: deps.config.WEBAUTHN_RP_ID,
    origin: deps.config.WEBAUTHN_ORIGIN,
  });

  const app = Fastify({
    logger: { level: deps.config.LOG_LEVEL },
  });

  await app.register(cookie);

  // Per-IP API rate limiting using Redis with automatic in-memory fallback when Redis is degraded
  app.addHook("onRequest", async (req, reply) => {
    const url = req.url;
    if (
      url.startsWith("/v1/worker/") ||
      url.startsWith("/v1/webhooks/") ||
      url === "/livez" ||
      url === "/readyz" ||
      url === "/metrics" ||
      url === "/.well-known/jwks.json"
    ) {
      return;
    }
    const rl = await redis.checkRateLimit(
      `api:${req.ip}`,
      deps.config.RATE_LIMIT_API_PER_MIN,
      60_000,
    );
    if (!rl.allowed) {
      return reply.code(429).send({ error: "API rate limit exceeded" });
    }
  });

  registerHealthRoutes(app, { apiPool, metrics, jwtIssuer });
  registerJwksRoutes(app, jwtIssuer);
  registerWorkerAuthRoutes(app, { apiPool, jwtIssuer, metrics });
  registerWorkerRpcRoutes(app, { apiPool, verifyWorker, wakeupBus, metrics });
  registerOidcRoutes(app, { config: deps.config, apiPool, metrics, resolvePrincipal });
  registerWebhookRoutes(app, {
    apiPool,
    wakeupBus,
    metrics,
    redis,
    rateLimitPerMin: deps.config.RATE_LIMIT_WEBHOOK_PER_MIN,
  });
  registerRunsRoutes(app, { apiPool, wakeupBus, resolvePrincipal });
  registerSseRoutes(app, {
    apiPool,
    wakeupBus,
    resolvePrincipal,
    ...(deps.sseHeartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: deps.sseHeartbeatIntervalMs }
      : {}),
    ...(deps.sseDegradedPollIntervalMs !== undefined
      ? { degradedPollIntervalMs: deps.sseDegradedPollIntervalMs }
      : {}),
  });
  registerApprovalRoutes(app, { apiPool, wakeupBus, metrics, resolvePrincipal, webauthn });
  registerForkRoutes(app, { apiPool, wakeupBus, resolvePrincipal });
  registerDemoChaosRoutes(app, {
    config: deps.config,
    resolvePrincipal,
    ...(deps.ecsClient !== undefined ? { ecsClient: deps.ecsClient } : {}),
  });

  app.get("/v1/ui-config", async () => ({
    authMode: deps.config.CHRONOGRAPH_AUTH_MODE,
    demoChaosEnabled: deps.config.ENABLE_DEMO_CHAOS,
    jaegerUiUrl: deps.config.JAEGER_UI_URL,
  }));

  // Serve built Vite SPA via @fastify/static on the same origin (http://localhost:8080)
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidateWebDirs = [
    deps.config.WEB_DIST_DIR,
    path.resolve(__dirname, "../web-dist"),
    path.resolve(__dirname, "../../web/dist"),
  ].filter((d): d is string => Boolean(d));
  const webDistDir = candidateWebDirs.find((d) => existsSync(path.join(d, "index.html")));

  if (webDistDir) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: "/",
      wildcard: false,
    });
    app.setNotFoundHandler((req, reply) => {
      if (
        req.method === "GET" &&
        !req.url.startsWith("/v1/") &&
        !req.url.startsWith("/.well-known/")
      ) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ error: "Not found" });
    });
  }

  app.addHook("onClose", async () => {
    if (ownsRedis) await redis.close();
    if (ownsPool) await apiPool.end();
  });

  return { app, apiPool, redis, jwtIssuer, metrics, wakeupBus };
}
