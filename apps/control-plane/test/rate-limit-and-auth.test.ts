import Fastify from "fastify";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import { ChronographClient, defineWorkflow } from "@hrbn/chronograph-sdk";
import { z } from "zod";
import {
  parseApiKeyToken,
  parseBearerHeader,
  SESSION_COOKIE_NAME,
  signSessionToken,
} from "../src/plugins/csrf-rbac.js";
import { loadConfig } from "../src/config.js";
import { registerApprovalRoutes } from "../src/routes/approvals.js";
import { registerOAuthRoutes } from "../src/routes/oauth.js";
import { registerSseRoutes } from "../src/routes/sse.js";
import { buildControlPlaneServer } from "../src/server.js";
import {
  createWorkerJwtIssuer,
  hashWorkerSecret,
  verifyWorkerSecret,
} from "../src/services/jwt-issuer.js";
import {
  createFastifyRateLimitStore,
  SlidingWindowRateLimiter,
} from "../src/services/rate-limit.js";
import rateLimit from "@fastify/rate-limit";
import type { WakeupBus } from "../src/services/wakeup.js";
import type { WebAuthnService } from "../src/services/webauthn.js";

describe("control-plane rate limiting & worker auth helpers", () => {
  it("caps per-key memory timestamps at max during 429 floods and preserves mixed-window keys", async () => {
    const limiter = new SlidingWindowRateLimiter();

    // First 3 requests allowed; subsequent 100 flood requests return current=4 without growing array
    for (let i = 1; i <= 3; i++) {
      const r = await limiter.increment("flood-key", 60_000, 3);
      expect(r.current).toBe(i);
    }
    for (let i = 0; i < 100; i++) {
      const r = await limiter.increment("flood-key", 60_000, 3);
      expect(r.current).toBe(4);
      expect(r.ttl).toBeGreaterThan(0);
      expect(r.ttl).toBeLessThanOrEqual(60_000);
    }

    // Store forwards v11 mergedRateLimitParams timeWindow and max correctly
    const StoreCtor = createFastifyRateLimitStore(limiter, 60_000);
    const store = new StoreCtor({});
    const child = store.child({
      timeWindow: 5_000,
    } as unknown as Parameters<typeof store.child>[0]);

    const res = await new Promise<{ current: number; ttl: number }>((resolve, reject) => {
      child.incr(
        "child-key",
        (err, val) => {
          if (err || !val) reject(err ?? new Error("missing result"));
          else resolve(val);
        },
        5_000,
        2,
      );
    });
    expect(res.current).toBe(1);
    expect(res.ttl).toBeLessThanOrEqual(5_000);

    // Mixed-window eviction: when memory map hits capacity, each key is pruned using ITS OWN windowMs,
    // not the incoming key's shorter windowMs.
    const bounded = new SlidingWindowRateLimiter(undefined, 2);
    expect((await bounded.increment("long-key", 60_000, 10)).current).toBe(1);
    expect((await bounded.increment("short-key", 20, 10)).current).toBe(1);
    await new Promise((r) => setTimeout(r, 35));
    // Incoming 20ms key triggers eviction: "short-key" (20ms) is expired and evicted,
    // while "long-key" (60_000ms, inserted earlier) MUST survive with its prior timestamp intact.
    expect((await bounded.increment("trigger-key", 20, 10)).current).toBe(1);
    expect((await bounded.increment("long-key", 60_000, 10)).current).toBe(2);
  });

  it("verifies worker secrets asynchronously without blocking the event loop", async () => {
    const hashed = hashWorkerSecret("super-secret-worker-key");
    expect(await verifyWorkerSecret("super-secret-worker-key", hashed)).toBe(true);
    expect(await verifyWorkerSecret("wrong-secret", hashed)).toBe(false);
    expect(await verifyWorkerSecret("x", "invalid-format")).toBe(false);
  });

  it("excludes shadow approvals on GET /v1/approvals?includeShadow=false and includes them only when true", async () => {
    const tenantId = "00000000-0000-4000-8000-000000000001";
    const executedApprovalSqls: string[] = [];
    const mockClient = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM chronograph.approval_requests")) {
          executedApprovalSqls.push(sql);
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const mockPool = {
      connect: vi.fn(async () => mockClient),
    } as unknown as pg.Pool;

    const app = Fastify();
    registerApprovalRoutes(app, {
      apiPool: mockPool,
      wakeupBus: {} as WakeupBus,
      metrics: createChronographMetrics(),
      webauthn: {} as WebAuthnService,
      resolvePrincipal: async () => ({
        ok: true,
        principal: {
          userId: "00000000-0000-4000-8000-000000000010",
          tenantId,
          actorId: "u1",
          email: "ops@demo.local",
          roles: ["operator"],
          authMethod: "session",
        },
      }),
    });

    try {
      const resDefault = await app.inject({ method: "GET", url: "/v1/approvals" });
      expect(resDefault.statusCode).toBe(200);
      const resFalse = await app.inject({ method: "GET", url: "/v1/approvals?includeShadow=false" });
      expect(resFalse.statusCode).toBe(200);
      const resZero = await app.inject({ method: "GET", url: "/v1/approvals?includeShadow=0" });
      expect(resZero.statusCode).toBe(200);
      const resTrue = await app.inject({ method: "GET", url: "/v1/approvals?includeShadow=true" });
      expect(resTrue.statusCode).toBe(200);

      expect(executedApprovalSqls).toHaveLength(4);
      expect(executedApprovalSqls[0]).toContain("is_shadow = false");
      expect(executedApprovalSqls[1]).toContain("is_shadow = false");
      expect(executedApprovalSqls[2]).toContain("is_shadow = false");
      expect(executedApprovalSqls[3]).not.toContain("is_shadow = false");
    } finally {
      await app.close();
    }
  });

  it("does not throw TDZ ReferenceError or leak timers when SSE wakeup fires mid-subscribe with closeOnTerminal=true", async () => {
    const runId = "00000000-0000-4000-8000-000000000042";
    const tenantId = "00000000-0000-4000-8000-000000000001";
    const unsubSpy = vi.fn();

    const mockClient = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM chronograph.workflow_runs")) {
          return {
            rows: [
              {
                id: runId,
                workflow_id: "wf-1",
                tenant_id: tenantId,
                namespace: "default",
                workflow_name: "wf",
                queue_name: "default",
                status: "COMPLETED",
                is_shadow: false,
                parent_run_id: null,
                forked_from_seq: null,
                last_seq: 2,
                quarantine_diff_json: null,
                input_json: { v: 1, encoding: "superjson", data: {} },
                output_json: { v: 1, encoding: "superjson", data: { ok: true } },
                error_json: null,
                created_at: new Date(),
                updated_at: new Date(),
                completed_at: new Date(),
              },
            ],
          };
        }
        if (sql.includes("FROM chronograph.run_fork_segments")) {
          return {
            rows: [
              {
                run_id: runId,
                seq: 2,
                tenant_id: tenantId,
                event_type: "WORKFLOW_COMPLETED",
                command_id: null,
                scheduled_seq: null,
                worker_build_id: "v1",
                payload_json: { output: { v: 1, encoding: "superjson", data: { ok: true } } },
                trace_context: null,
                created_at: new Date(),
              },
            ],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const mockPool = {
      connect: vi.fn(async () => mockClient),
    } as unknown as pg.Pool;

    const wakeupBus = {
      publish: vi.fn(),
      publishRunEvent: vi.fn(),
      notifyRunCommitted: vi.fn(),
      publishTenantRunUpdate: vi.fn(),
      prepareWait: vi.fn(),
      waitFor: vi.fn(),
      isRedisDegraded: () => false,
      subscribeTenantRunsReady: vi.fn(async () => unsubSpy),
      subscribeRunEventsReady: vi.fn(async (_id: string, listener: (seq: number) => void) => {
        // Trigger local wakeup BEFORE subscribeRunEventsReady resolves (exact RedisCoordinator race)
        listener(2);
        await new Promise((r) => setTimeout(r, 15));
        return unsubSpy;
      }),
    } as unknown as WakeupBus;

    const app = Fastify();
    registerSseRoutes(app, {
      apiPool: mockPool,
      wakeupBus,
      resolvePrincipal: async () => ({
        ok: true,
        principal: {
          userId: "00000000-0000-4000-8000-000000000010",
          tenantId,
          actorId: "u1",
          email: "ops@demo.local",
          roles: ["operator"],
          authMethod: "session",
        },
      }),
      heartbeatIntervalMs: 50,
      degradedPollIntervalMs: 50,
    });

    try {
      const res = await app.inject({
        method: "GET",
        url: `/v1/runs/${runId}/stream?closeOnTerminal=true`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("event: WORKFLOW_COMPLETED");
      expect(unsubSpy).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("parses Bearer headers case-insensitively and distinguishes absent vs malformed headers", () => {
    expect(parseBearerHeader(undefined)).toEqual({ kind: "none" });
    expect(parseBearerHeader("")).toEqual({ kind: "none" });
    expect(parseBearerHeader("Basic dXNlcjpwYXNz")).toEqual({ kind: "none" });
    expect(parseBearerHeader("Bearer")).toEqual({ kind: "malformed" });
    expect(parseBearerHeader("bearer   ")).toEqual({ kind: "malformed" });
    expect(parseBearerHeader("Bearer tok1 extra")).toEqual({ kind: "malformed" });
    expect(parseBearerHeader("  bEaReR   chg_live_abc123_secret0123456789  ")).toEqual({
      kind: "token",
      token: "chg_live_abc123_secret0123456789",
    });

    expect(parseApiKeyToken("chg_live_abc123_secret0123456789")).toEqual({
      keyPrefix: "chg_live_abc123",
      secret: "secret0123456789",
    });
    expect(parseApiKeyToken("chg_live_bad")).toBeNull();
  });

  it("enforces strict audience separation between worker JWTs and OAuth2 API JWTs", async () => {
    const issuer = await createWorkerJwtIssuer({ allowEphemeralKey: true });
    const tenantId = "00000000-0000-4000-8000-000000000001";

    const workerTok = await issuer.signWorkerToken({
      sub: "worker-client:w1",
      tenantId,
      namespace: "default",
      queues: ["default"],
      queueMode: "live",
      workerBuildId: "v1",
    });
    const apiTok = await issuer.signApiToken({
      sub: "oauth-client:oac_1",
      tenantId,
      roles: ["operator"],
    });

    expect(await issuer.verifyWorkerToken(workerTok.accessToken)).not.toBeNull();
    expect(await issuer.verifyApiToken(workerTok.accessToken)).toBeNull();

    expect(await issuer.verifyApiToken(apiTok.accessToken)).toEqual({
      sub: "oauth-client:oac_1",
      tenantId,
      roles: ["operator"],
    });
    expect(await issuer.verifyWorkerToken(apiTok.accessToken)).toBeNull();
  });

  it("enforces RFC 6749 contracts, cache headers, and 30/min IP rate limit on POST /v1/oauth/token", async () => {
    const tenantId = "00000000-0000-4000-8000-000000000001";
    const clientSecret = "oauth-secret-value-123";
    const secretHash = hashWorkerSecret(clientSecret);
    const revokedHash = hashWorkerSecret("revoked-secret");

    const mockPool = {
      query: vi.fn(async (_sql: string, params: unknown[]) => {
        const cid = params[0];
        if (cid === "oac_valid") {
          return {
            rows: [
              {
                client_id: "oac_valid",
                tenant_id: tenantId,
                name: "ci-bot",
                secret_hash: secretHash,
                roles: ["operator", "viewer"],
                revoked_at: null,
              },
            ],
          };
        }
        if (cid === "oac_revoked") {
          return {
            rows: [
              {
                client_id: "oac_revoked",
                tenant_id: tenantId,
                name: "old-bot",
                secret_hash: revokedHash,
                roles: ["operator"],
                revoked_at: new Date(),
              },
            ],
          };
        }
        return { rows: [] };
      }),
    } as unknown as pg.Pool;

    const jwtIssuer = await createWorkerJwtIssuer({ allowEphemeralKey: true });
    const limiter = new SlidingWindowRateLimiter();
    const app = Fastify();
    await app.register(rateLimit, {
      global: true,
      max: 600,
      timeWindow: 60_000,
      store: createFastifyRateLimitStore(limiter, 60_000),
      allowList: (req) => !req.url.startsWith("/v1/"),
    });
    registerOAuthRoutes(app, {
      apiPool: mockPool,
      jwtIssuer,
      metrics: createChronographMetrics(),
      tokenTtlSeconds: 600,
    });

    try {
      // Missing grant_type -> 400 invalid_request
      const rMissing = await app.inject({
        method: "POST",
        url: "/v1/oauth/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload: "client_id=oac_valid&client_secret=oauth-secret-value-123",
      });
      expect(rMissing.statusCode).toBe(400);
      expect(rMissing.headers["cache-control"]).toBe("no-store");
      expect(rMissing.headers.pragma).toBe("no-cache");
      expect(rMissing.json<{ error: string }>().error).toBe("invalid_request");

      // Unsupported grant_type -> 400 unsupported_grant_type
      const rGrant = await app.inject({
        method: "POST",
        url: "/v1/oauth/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload: "grant_type=password&client_id=oac_valid&client_secret=oauth-secret-value-123",
      });
      expect(rGrant.statusCode).toBe(400);
      expect(rGrant.json<{ error: string }>().error).toBe("unsupported_grant_type");

      // Both Basic + body creds -> 400 invalid_request
      const basicHdr = `Basic ${Buffer.from(`oac_valid:${clientSecret}`).toString("base64")}`;
      const rBoth = await app.inject({
        method: "POST",
        url: "/v1/oauth/token",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: basicHdr,
        },
        payload: `grant_type=client_credentials&client_id=oac_valid&client_secret=${clientSecret}`,
      });
      expect(rBoth.statusCode).toBe(400);
      expect(rBoth.json<{ error: string }>().error).toBe("invalid_request");

      // Revoked client -> 401 invalid_client
      const rRevoked = await app.inject({
        method: "POST",
        url: "/v1/oauth/token",
        headers: { "content-type": "application/json" },
        payload: {
          grant_type: "client_credentials",
          client_id: "oac_revoked",
          client_secret: "revoked-secret",
        },
      });
      expect(rRevoked.statusCode).toBe(401);
      expect(rRevoked.json<{ error: string }>().error).toBe("invalid_client");

      // Valid form-urlencoded + Basic auth -> 200 with Ed25519 JWT
      const rOkBasic = await app.inject({
        method: "POST",
        url: "/v1/oauth/token",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: basicHdr,
        },
        payload: "grant_type=client_credentials",
      });
      expect(rOkBasic.statusCode).toBe(200);
      expect(rOkBasic.headers["cache-control"]).toBe("no-store");
      const okJson = rOkBasic.json<{
        access_token: string;
        token_type: string;
        expires_in: number;
        scope: string;
      }>();
      expect(okJson.token_type).toBe("Bearer");
      expect(okJson.expires_in).toBe(600);
      expect(okJson.scope).toBe("operator viewer");
      expect(await jwtIssuer.verifyApiToken(okJson.access_token)).toEqual({
        sub: "oauth-client:oac_valid",
        tenantId,
        roles: ["operator", "viewer"],
      });

      // RFC 6749 §3.3: requesting a restricted subset scope grants ONLY that subset
      const rSubset = await app.inject({
        method: "POST",
        url: "/v1/oauth/token",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: basicHdr,
        },
        payload: "grant_type=client_credentials&scope=viewer",
      });
      expect(rSubset.statusCode).toBe(200);
      const subsetJson = rSubset.json<{ access_token: string; scope: string }>();
      expect(subsetJson.scope).toBe("viewer");
      expect(await jwtIssuer.verifyApiToken(subsetJson.access_token)).toEqual({
        sub: "oauth-client:oac_valid",
        tenantId,
        roles: ["viewer"],
      });

      // Requesting an unknown or overprivileged scope -> 400 invalid_scope
      for (const badScope of ["tenant_admin", "viewer unknown_scope"]) {
        const rBadScope = await app.inject({
          method: "POST",
          url: "/v1/oauth/token",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: basicHdr,
          },
          payload: `grant_type=client_credentials&scope=${encodeURIComponent(badScope)}`,
        });
        expect(rBadScope.statusCode).toBe(400);
        expect(rBadScope.json<{ error: string }>().error).toBe("invalid_scope");
      }

      // Duplicate form parameters (RFC 6749 §3.2 & §5.2) -> 400 invalid_request BEFORE credential lookup
      const callsBeforeDup = (mockPool.query as ReturnType<typeof vi.fn>).mock.calls.length;
      for (const dupBody of [
        `grant_type=client_credentials&grant_type=client_credentials&client_id=oac_valid&client_secret=${clientSecret}`,
        `grant_type=client_credentials&client_id=oac_valid&client_id=oac_other&client_secret=${clientSecret}`,
        `grant_type=client_credentials&client_id=oac_valid&client_secret=bad&client_secret=${clientSecret}`,
      ]) {
        const rDup = await app.inject({
          method: "POST",
          url: "/v1/oauth/token",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          payload: dupBody,
        });
        expect(rDup.statusCode).toBe(400);
        expect(rDup.headers["cache-control"]).toBe("no-store");
        expect(rDup.json<{ error: string }>().error).toBe("invalid_request");
      }
      expect((mockPool.query as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeDup);

      // Valid form-urlencoded body creds (already at 11 requests; send 19 more -> 30 total, 31st -> 429)
      for (let i = 0; i < 19; i++) {
        const r = await app.inject({
          method: "POST",
          url: "/v1/oauth/token",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          payload: "grant_type=invalid_for_fast_rl_test",
        });
        expect(r.statusCode).toBe(400);
      }
      const r31 = await app.inject({
        method: "POST",
        url: "/v1/oauth/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload: "grant_type=invalid_for_fast_rl_test",
      });
      expect(r31.statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });

  describe("ChronographClient auth configuration & singleflight OAuth2 coalescing", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("rejects configuring both apiKey and oauth2 simultaneously", () => {
      expect(
        () =>
          new ChronographClient({
            baseUrl: "http://localhost:8080",
            apiKey: "chg_live_a_0123456789abcdef",
            oauth2: { clientId: "oac_1", clientSecret: "sec" },
          }),
      ).toThrow(/cannot be configured with both apiKey and oauth2/);
    });

    it("coalesces concurrent cold-start OAuth2 token fetches into a single POST /v1/oauth/token", async () => {
      let tokenFetches = 0;
      const mockFetch = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/v1/oauth/token")) {
          tokenFetches += 1;
          await new Promise((r) => setTimeout(r, 25));
          return new Response(
            JSON.stringify({ access_token: "jwt-singleflight", token_type: "Bearer", expires_in: 900 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ runId: "run-1", outcome: "CREATED" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      });
      vi.stubGlobal("fetch", mockFetch);

      const wf = defineWorkflow({
        name: "sf-wf",
        queue: "default",
        input: z.object({ n: z.number() }),
        async run(_ctx, input) {
          return input.n;
        },
      });

      const client = new ChronographClient({
        baseUrl: "http://localhost:8080",
        oauth2: { clientId: "oac_sf", clientSecret: "sec_sf" },
      });
      try {
        await Promise.all([
          client.start(wf, { n: 1 }),
          client.start(wf, { n: 2 }),
          client.start(wf, { n: 3 }),
          client.start(wf, { n: 4 }),
        ]);
        expect(tokenFetches).toBe(1);
      } finally {
        client.close();
      }
    });
  });

  it("caps pre-auth Bearer chg_... API key floods by IP before scrypt/DB lookup (case-insensitive)", async () => {
    const querySpy = vi.fn(async () => ({ rows: [] }));
    const mockPool = { query: querySpy } as unknown as pg.Pool;
    const { app } = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: "postgres://unused:unused@127.0.0.1:5432/unused",
        CHRONOGRAPH_AUTH_MODE: "oidc",
        CHRONOGRAPH_SESSION_SECRET: "rate-limit-oidc-test-session-secret-0123",
        RATE_LIMIT_API_PER_MIN: "2",
        LOG_LEVEL: "silent",
      }),
      apiPool: mockPool,
      jwtIssuer: await createWorkerJwtIssuer({ allowEphemeralKey: true }),
    });

    try {
      // RATE_LIMIT_API_PER_MIN=2 -> pre-auth chg_ IP ceiling is 4; requests 1-2 hit 401 (api:ip cap is 2),
      // requests 3-4 hit 429 from global api:ip limiter, and request 5 hits 429 from Stage 1 pre-auth hook
      // BEFORE querySpy/scrypt runs.
      for (let i = 0; i < 6; i++) {
        const res = await app.inject({
          method: "GET",
          url: "/v1/runs",
          headers: { authorization: `bearer chg_live_flood${i}_0123456789abcdef` },
        });
        if (i >= 4) {
          expect(res.statusCode).toBe(429);
        }
      }
      // Requests 5 and 6 were stopped in Stage 1 before calling lookup_api_key_v1
      expect(querySpy).toHaveBeenCalledTimes(4);
    } finally {
      await app.close();
    }
  });

  it("skips API authentication in keyGenerator on exempt routes (worker RPC, webhooks, non-/v1/)", async () => {
    const querySpy = vi.fn(async () => ({ rows: [] }));
    const mockPool = { query: querySpy } as unknown as pg.Pool;
    const jwtIssuer = await createWorkerJwtIssuer({ allowEphemeralKey: true });
    const tenantId = "00000000-0000-4000-8000-000000000001";
    const workerJwt = (
      await jwtIssuer.signWorkerToken({
        sub: "worker-client:w1",
        tenantId,
        namespace: "default",
        queues: ["default"],
        queueMode: "live",
        workerBuildId: "v1",
      })
    ).accessToken;

    const { app } = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: "postgres://unused:unused@127.0.0.1:5432/unused",
        CHRONOGRAPH_AUTH_MODE: "oidc",
        CHRONOGRAPH_SESSION_SECRET: "rate-limit-oidc-test-session-secret-0123",
        LOG_LEVEL: "silent",
      }),
      apiPool: mockPool,
      jwtIssuer,
    });

    try {
      // 1. Valid worker JWT on /v1/worker/tasks/claim must NOT trigger OAUTH_JWT_INVALID metrics
      await app.inject({
        method: "POST",
        url: "/v1/worker/tasks/claim",
        headers: { authorization: `Bearer ${workerJwt}` },
        payload: {}, // 400 validation error after worker auth succeeds; never touches API auth
      });
      const metricsBody = (await app.inject({ method: "GET", url: "/metrics" })).body;
      expect(metricsBody).not.toContain('error_class="OAUTH_JWT_INVALID"');

      // 2. API key header sent to /livez or /v1/worker/tasks/claim must NOT invoke lookup_api_key_v1
      querySpy.mockClear();
      const livezRes = await app.inject({
        method: "GET",
        url: "/livez",
        headers: { authorization: "Bearer chg_live_exempt1_0123456789abcdef" },
      });
      expect(livezRes.statusCode).toBe(200);

      const workerWithApiKey = await app.inject({
        method: "POST",
        url: "/v1/worker/tasks/claim",
        headers: { authorization: "Bearer chg_live_exempt2_0123456789abcdef" },
        payload: {},
      });
      expect(workerWithApiKey.statusCode).toBe(401);
      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("respects short 1s OAuth2 token lifetimes and normalizes case-insensitive Authorization headers in ChronographClient", async () => {
    let tokenSeq = 0;
    const seenAuthHeaders: string[] = [];
    const seenCustomHeaders: (string | null)[] = [];
    const mockFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/oauth/token")) {
        tokenSeq += 1;
        return new Response(
          JSON.stringify({
            access_token: `short-jwt-${tokenSeq}`,
            token_type: "Bearer",
            expires_in: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const hdrs = new Headers(init?.headers);
      seenAuthHeaders.push(hdrs.get("authorization") ?? "");
      seenCustomHeaders.push(hdrs.get("x-custom"));
      return new Response(JSON.stringify({ id: "run-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", mockFetch);

    // 1. Short 1s OAuth2 TTL must NOT be reused 2 seconds later
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const oauthClient = new ChronographClient({
      baseUrl: "http://localhost:8080",
      headers: { Authorization: "Bearer stale-caller-header", "X-Custom": "yes" },
      oauth2: { clientId: "oac_short", clientSecret: "sec_short" },
    });
    try {
      await oauthClient.getRun("run-1");
      expect(seenAuthHeaders[0]).toBe("Bearer short-jwt-1");
      expect(seenCustomHeaders[0]).toBe("yes");

      // Advance clock 2 seconds past issuance of 1-second token -> must fetch fresh token
      nowSpy.mockReturnValue(baseNow + 2_000);
      await oauthClient.getRun("run-1");
      expect(tokenSeq).toBe(2);
      expect(seenAuthHeaders[1]).toBe("Bearer short-jwt-2");
    } finally {
      oauthClient.close();
      nowSpy.mockRestore();
    }

    // 2. apiKey replaces mixed-case Authorization header cleanly without combining values
    try {
      const apiKeyClient = new ChronographClient({
        baseUrl: "http://localhost:8080",
        headers: { Authorization: "Bearer stale-caller-header", "X-Custom": "keep" },
        apiKey: "chg_live_norm1_0123456789abcdef",
      });
      await apiKeyClient.getRun("run-1");
      expect(seenAuthHeaders[2]).toBe("Bearer chg_live_norm1_0123456789abcdef");
      expect(seenCustomHeaders[2]).toBe("keep");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps session membership DB queries behind the rate limiter when session quota returns 429", async () => {
    const tenantId = "00000000-0000-4000-8000-000000000001";
    const userId = "00000000-0000-4000-8000-000000000010";
    const sessionSecret = "test-session-secret-0123456789abcdef";
    const connectSpy = vi.fn(async () => ({
      query: vi.fn(async (sql: string) => {
        if (sql.includes("tenant_memberships")) {
          return { rows: [{ role: "viewer" }] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    }));
    const mockPool = { connect: connectSpy } as unknown as pg.Pool;

    const { app } = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: "postgres://unused:unused@127.0.0.1:5432/unused",
        CHRONOGRAPH_AUTH_MODE: "oidc",
        CHRONOGRAPH_SESSION_SECRET: sessionSecret,
        RATE_LIMIT_API_PER_MIN: "2",
        LOG_LEVEL: "silent",
      }),
      apiPool: mockPool,
      jwtIssuer: await createWorkerJwtIssuer({ allowEphemeralKey: true }),
    });

    try {
      const token = await signSessionToken(sessionSecret, {
        oidcSub: "sub-rate-limit-session",
        userId,
        tenantId,
        email: "viewer@test.local",
      });
      const cookie = `${SESSION_COOKIE_NAME}=${token}`;

      // First 2 requests pass rate limit and hit DB (getUserRoles + listWorkflowRuns)
      expect((await app.inject({ method: "GET", url: "/v1/runs", headers: { cookie } })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/v1/runs", headers: { cookie } })).statusCode).toBe(200);
      const connectsAfterAllowed = connectSpy.mock.calls.length;
      expect(connectsAfterAllowed).toBeGreaterThan(0);

      // Requests 3–5 are rejected with 429 BEFORE any DB connection / getUserRoles lookup occurs
      for (let i = 0; i < 3; i++) {
        const res = await app.inject({ method: "GET", url: "/v1/runs", headers: { cookie } });
        expect(res.statusCode).toBe(429);
      }
      expect(connectSpy).toHaveBeenCalledTimes(connectsAfterAllowed);
    } finally {
      await app.close();
    }
  });

  it("keeps a 1s API JWT valid for at least its full advertised TTL when issued 950ms into a second", async () => {
    const issuer = await createWorkerJwtIssuer({ allowEphemeralKey: true });
    const tenantId = "00000000-0000-4000-8000-000000000001";
    const wholeSecMs = Math.floor(Date.now() / 1000) * 1000;
    const issuedAtMs = wholeSecMs + 950;

    vi.useFakeTimers();
    try {
      vi.setSystemTime(issuedAtMs);
      const signed = await issuer.signApiToken(
        { sub: "oauth-client:oac_boundary", tenantId, roles: ["operator"] },
        1,
      );
      expect(signed.expiresIn).toBe(1);

      // 800ms after issuance (750ms into the next second) the 1s token must STILL verify cleanly
      vi.setSystemTime(issuedAtMs + 800);
      const verified = await issuer.verifyApiToken(signed.accessToken);
      expect(verified).toEqual({
        sub: "oauth-client:oac_boundary",
        tenantId,
        roles: ["operator"],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off OAuth2 proactive refresh attempts after 429 failures and honors Retry-After", async () => {
    let tokenCalls = 0;
    let shouldFailRefresh = false;
    const mockFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/oauth/token")) {
        tokenCalls += 1;
        if (shouldFailRefresh) {
          return new Response(JSON.stringify({ error: "invalid_request" }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "5" },
          });
        }
        return new Response(
          JSON.stringify({
            access_token: `tok-${tokenCalls}`,
            token_type: "Bearer",
            expires_in: 60,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ id: "run-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", mockFetch);

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const client = new ChronographClient({
      baseUrl: "http://localhost:8080",
      oauth2: { clientId: "oac_bo", clientSecret: "sec_bo", refreshFraction: 0.5 },
    });

    try {
      // Initial exchange (t=0s): 60s token -> proactive refreshAtMs = t+30s
      await client.getRun("run-1");
      expect(tokenCalls).toBe(1);

      // Move to t=35s (in proactive refresh window, token still valid until t=58s); fail with 429 Retry-After: 5
      shouldFailRefresh = true;
      nowSpy.mockReturnValue(baseNow + 35_000);
      await client.getRun("run-1");
      await new Promise((r) => setTimeout(r, 10)); // allow background fetch rejection to settle
      expect(tokenCalls).toBe(2);

      // Subsequent requests at t=36s..39s MUST NOT hammer /v1/oauth/token while Retry-After: 5 is active
      for (const offset of [36_000, 37_000, 38_000, 39_000]) {
        nowSpy.mockReturnValue(baseNow + offset);
        await client.getRun("run-1");
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(tokenCalls).toBe(2);

      // At t=41s (past the 5s Retry-After deadline), proactive refresh retries and succeeds
      shouldFailRefresh = false;
      nowSpy.mockReturnValue(baseNow + 41_000);
      await client.getRun("run-1");
      await new Promise((r) => setTimeout(r, 10));
      expect(tokenCalls).toBe(3);
    } finally {
      client.close();
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
