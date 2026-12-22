import Fastify from "fastify";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createChronographMetrics } from "@chronograph/protocol/telemetry";
import { registerApprovalRoutes } from "../src/routes/approvals.js";
import { registerSseRoutes } from "../src/routes/sse.js";
import { hashWorkerSecret, verifyWorkerSecret } from "../src/services/jwt-issuer.js";
import {
  createFastifyRateLimitStore,
  SlidingWindowRateLimiter,
} from "../src/services/rate-limit.js";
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
});
