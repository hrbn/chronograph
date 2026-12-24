import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { createPgPool, setDbPoolWaitObserver } from "@hrbn/chronograph-db";
import { createChronographMetrics, type ChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import type { ControlPlaneConfig } from "./config.js";
import {
  createAuthResolvers,
  hasAuthCredential,
  parseBearerHeader,
  type PrincipalResolver,
} from "./plugins/csrf-rbac.js";
import { createWorkerAuthVerifier, type WorkerAuthVerifier } from "./plugins/worker-auth.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerApprovalRoutes } from "./routes/approvals.js";
import { registerDemoChaosRoutes, type EcsChaosClient } from "./routes/demo-chaos.js";
import { registerForkRoutes } from "./routes/forks.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerJwksRoutes } from "./routes/jwks.js";
import { registerOAuthRoutes } from "./routes/oauth.js";
import {
  isOidcLoginConfigured,
  isPasswordLoginConfigured,
  registerOidcRoutes,
} from "./routes/oidc.js";
import { registerRunsRoutes } from "./routes/runs.js";
import { registerSseRoutes } from "./routes/sse.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import { registerWorkerAuthRoutes } from "./routes/worker-auth.js";
import { registerWorkerRpcRoutes } from "./routes/worker-rpc.js";
import { createWorkerJwtIssuer, type WorkerJwtIssuer } from "./services/jwt-issuer.js";
import { createFastifyRateLimitStore, SlidingWindowRateLimiter } from "./services/rate-limit.js";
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
  setDbPoolWaitObserver((seconds) => metrics.dbPoolWaitSeconds.observe(seconds));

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
      allowEphemeralKey: deps.config.CHRONOGRAPH_AUTH_MODE === "dev",
    }));

  const rateLimiter = new SlidingWindowRateLimiter(redis);
  const wakeupBus = deps.wakeupBus ?? createWakeupBus(redis);
  const verifyWorker = deps.verifyWorker ?? createWorkerAuthVerifier(deps.config, jwtIssuer);
  const authResolvers = createAuthResolvers({
    config: deps.config,
    apiPool,
    metrics,
    jwtIssuer,
  });
  const resolveRateLimitTenant = authResolvers.resolveRateLimitTenant;
  const resolvePrincipal: PrincipalResolver = deps.resolvePrincipal ?? authResolvers.resolvePrincipal;

  const webauthn = new WebAuthnService({
    rpName: deps.config.WEBAUTHN_RP_NAME,
    rpId: deps.config.WEBAUTHN_RP_ID,
    origin: deps.config.WEBAUTHN_ORIGIN,
  });

  const app = Fastify({
    logger: { level: deps.config.LOG_LEVEL },
  });

  await app.register(cookie);

  // Routes that use their own authentication / rate-limiting (worker RPC, worker token exchange,
  // HMAC webhooks, OAuth2 token exchange, and non-/v1/ health/metrics/SPA routes) must NEVER run
  // API key / OAuth2 Bearer authentication in Stage 1 or Stage 2 keyGenerator.
  const isApiAuthExcludedRoute = (url: string): boolean =>
    !url.startsWith("/v1/") ||
    url.startsWith("/v1/worker/") ||
    url.startsWith("/v1/webhooks/") ||
    url.startsWith("/v1/oauth/");

  // Stage 1: Early pre-auth IP ceiling specifically for `/v1/` requests carrying `Bearer chg_...`
  // API keys BEFORE `@fastify/rate-limit`'s keyGenerator or route handlers invoke scrypt.
  app.addHook("onRequest", async (req, reply) => {
    if (isApiAuthExcludedRoute(req.url)) {
      return;
    }
    const bearer = parseBearerHeader(req.headers.authorization);
    if (bearer.kind === "token" && bearer.token.startsWith("chg_")) {
      const ipCap = deps.config.RATE_LIMIT_API_PER_MIN * 2;
      const rl = await rateLimiter.increment(`api-key:ip:${req.ip}`, 60_000, ipCap);
      if (rl.current > ipCap) {
        reply.header("retry-after", String(Math.ceil(rl.ttl / 1000)));
        return reply.code(429).send({
          statusCode: 429,
          error: "API rate limit exceeded",
        });
      }
    }
  });

  // Stage 2: Per-tenant / per-IP sliding-window API rate limiting via @fastify/rate-limit backed by
  // Redis ZSETs with automatic bounded in-memory fallback when Redis is degraded.
  await app.register(rateLimit, {
    global: true,
    max: deps.config.RATE_LIMIT_API_PER_MIN,
    timeWindow: 60_000,
    store: createFastifyRateLimitStore(rateLimiter, 60_000),
    allowList: (req) => {
      const url = req.url;
      return (
        !url.startsWith("/v1/") ||
        (url.startsWith("/v1/worker/") && !url.startsWith("/v1/worker/auth/")) ||
        url.startsWith("/v1/webhooks/")
      );
    },
    keyGenerator: async (req) => {
      // @fastify/rate-limit v11 invokes keyGenerator BEFORE allowList; skip API authentication
      // on excluded routes so worker JWTs / non-API routes never trigger API auth or scrypt.
      if (isApiAuthExcludedRoute(req.url)) {
        return `api:ip:${req.ip}`;
      }
      // Only resolve tenant identity when a credential is present so public `/v1/*` routes
      // never pollute MISSING_SESSION metrics, and keep session membership DB queries behind
      // the rate limiter.
      if (hasAuthCredential(req, deps.config.CHRONOGRAPH_AUTH_MODE)) {
        const tenantId = await resolveRateLimitTenant(req);
        if (tenantId) {
          return `api:tenant:${tenantId}`;
        }
      }
      return `api:ip:${req.ip}`;
    },
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: ctx.statusCode,
      error: "API rate limit exceeded",
    }),
  });

  registerHealthRoutes(app, { apiPool, metrics, jwtIssuer });
  registerJwksRoutes(app, jwtIssuer);
  registerWorkerAuthRoutes(app, { apiPool, jwtIssuer, metrics });
  registerOAuthRoutes(app, {
    apiPool,
    jwtIssuer,
    metrics,
    tokenTtlSeconds: deps.config.OAUTH_TOKEN_TTL_SECONDS,
  });
  registerWorkerRpcRoutes(app, { apiPool, verifyWorker, wakeupBus, metrics });
  registerOidcRoutes(app, { config: deps.config, apiPool, metrics, resolvePrincipal });
  registerWebhookRoutes(app, {
    apiPool,
    wakeupBus,
    metrics,
    rateLimiter,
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
  registerAdminRoutes(app, { apiPool, resolvePrincipal });
  registerForkRoutes(app, { apiPool, wakeupBus, resolvePrincipal });
  registerDemoChaosRoutes(app, {
    config: deps.config,
    apiPool,
    resolvePrincipal,
    ...(deps.ecsClient !== undefined ? { ecsClient: deps.ecsClient } : {}),
  });

  app.get("/v1/ui-config", async () => ({
    authMode: deps.config.CHRONOGRAPH_AUTH_MODE,
    demoMode: deps.config.ENABLE_DEMO_MODE,
    oidcEnabled: isOidcLoginConfigured(deps.config),
    oidcProviderName: deps.config.OIDC_PROVIDER_NAME,
    passwordLoginEnabled: isPasswordLoginConfigured(deps.config),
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
