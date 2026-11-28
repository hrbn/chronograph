import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import {
  claimTaskBatch,
  createPgPool,
  runMigrations,
  withTenantTx,
} from "@chronograph/db";
import { defaultPayloadCodec } from "@chronograph/protocol";
import { loadConfig } from "../src/config.js";
import { buildControlPlaneServer } from "../src/server.js";
import { RedisCoordinator } from "../src/services/redis.js";
import { createChronographMetrics } from "@chronograph/protocol/telemetry";
import { Redis } from "ioredis";

function withRole(connUri: string, role: string, password: string): string {
  const url = new URL(connUri);
  url.username = role;
  url.password = password;
  return url.toString();
}

interface ParsedSseEvent {
  id: number;
  event: string;
  data: { seq: number; eventType: string };
}

async function readSseEvents(
  url: string,
  opts: { headers?: Record<string, string>; expectedCount: number; timeoutMs?: number },
): Promise<ParsedSseEvent[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8_000);
  const collected: ParsedSseEvent[] = [];

  try {
    const res = await fetch(url, {
      headers: opts.headers ?? {},
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    while (collected.length < opts.expectedCount) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const blocks = buf.split("\n\n");
      buf = blocks.pop() ?? "";
      for (const block of blocks) {
        if (!block.trim() || block.startsWith(":")) continue;
        let id = 0;
        let event = "";
        let dataStr = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) id = Number(line.slice(4));
          else if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) dataStr = line.slice(6);
        }
        if (id > 0 && dataStr) {
          collected.push({ id, event, data: JSON.parse(dataStr) as { seq: number; eventType: string } });
        }
        if (collected.length >= opts.expectedCount) {
          controller.abort();
          break;
        }
      }
    }
  } catch (err) {
    if (!(err instanceof Error && err.name === "AbortError")) {
      throw err;
    }
  } finally {
    clearTimeout(timeout);
  }
  return collected;
}

describe("Ephemeral Redis Coordination, Lossless SSE & Redis Degradation (PG17 + Redis)", () => {
  let pgContainer: StartedPostgreSqlContainer;
  let redisContainer: StartedRedisContainer;
  let adminPool: pg.Pool;
  let apiPool: pg.Pool;
  let app: FastifyInstance;
  let baseUrl: string;
  let tenantId: string;

  beforeAll(async () => {
    [pgContainer, redisContainer] = await Promise.all([
      new PostgreSqlContainer("postgres:17-alpine").start(),
      new RedisContainer("redis:7-alpine").start(),
    ]);

    const basePg = pgContainer.getConnectionUri();
    adminPool = createPgPool(basePg, 5);
    await runMigrations(adminPool);
    await adminPool.query("ALTER ROLE chronograph_api WITH LOGIN PASSWORD 'api_pass'");
    apiPool = createPgPool(withRole(basePg, "chronograph_api", "api_pass"), 10);

    const t = await adminPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug) VALUES ('sse-tenant') RETURNING id",
    );
    tenantId = t.rows[0]!.id;

    const built = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: withRole(basePg, "chronograph_api", "api_pass"),
        REDIS_URL: redisContainer.getConnectionUrl(),
        CHRONOGRAPH_AUTH_MODE: "dev",
        CHRONOGRAPH_DEV_WORKER_TOKEN: "sse-worker-token",
        CHRONOGRAPH_DEV_TENANT_ID: tenantId,
        RATE_LIMIT_API_PER_MIN: "40",
        LOG_LEVEL: "silent",
      }),
      apiPool,
      sseDegradedPollIntervalMs: 250,
    });
    app = built.app;
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await apiPool?.end();
    await adminPool?.end();
    await redisContainer?.stop().catch(() => {});
    await pgContainer?.stop();
  });

  it("awaits Redis SUBSCRIBE acknowledgment in subscribeReady before external publishes arrive", async () => {
    const coord = new RedisCoordinator({
      redisUrl: redisContainer.getConnectionUrl(),
      metrics: createChronographMetrics(),
    });
    const externalPub = new Redis(redisContainer.getConnectionUrl());
    await coord.connect();
    try {
      const received: string[] = [];
      // Run 20 distinct fresh channels back-to-back with immediate external publish right after subscribeReady resolves
      for (let i = 0; i < 20; i++) {
        const ch = `chronograph:test:ack:${i}`;
        let resolveMsg!: () => void;
        const gotMsg = new Promise<void>((resolve) => {
          resolveMsg = resolve;
        });
        const unsub = await coord.subscribeReady(ch, (msg) => {
          received.push(msg);
          resolveMsg();
        });
        const subscribers = await externalPub.publish(ch, `msg-${i}`);
        expect(subscribers).toBeGreaterThanOrEqual(1);
        await gotMsg;
        unsub();
      }
      expect(received).toHaveLength(20);
    } finally {
      await externalPub.quit();
      await coord.close();
    }
  });

  it("streams lossless deduplicated SSE events with Last-Event-ID and degrades cleanly when Redis stops", async () => {
    // Verify Redis healthy initially
    const initialMetrics = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(initialMetrics).toContain("chronograph_redis_degraded 0");

    // 1. Start a run (seq 1: WORKFLOW_STARTED)
    const createRes = await fetch(`${baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workflowName: "vendor-payout",
        workflowId: "wf-sse-1",
        queueName: "q-sse",
        input: { invoiceId: "inv-sse" },
      }),
    });
    expect(createRes.status).toBe(201);
    const { runId } = (await createRes.json()) as { runId: string };

    // 2. Open SSE stream, then append turn completion (seq 2: TURN_STARTED, 3: UUID_RECORDED, 4: TURN_COMPLETED)
    const streamPromise = readSseEvents(`${baseUrl}/v1/runs/${runId}/stream`, {
      expectedCount: 4,
      timeoutMs: 6_000,
    });

    await new Promise((r) => setTimeout(r, 150));

    const [turn] = await withTenantTx(apiPool, tenantId, (c) =>
      claimTaskBatch(c, {
        tenantId,
        namespace: "default",
        queueName: "q-sse",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-sse",
      }),
    );
    expect(turn).toBeDefined();

    // Complete turn via Worker RPC so Redis pub/sub wake-up fires
    const compRes = await fetch(`${baseUrl}/v1/worker/tasks/${turn!.id}/complete`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sse-worker-token",
        "x-chronograph-tenant-id": tenantId,
        "x-chronograph-queues": "q-sse",
      },
      body: JSON.stringify({
        taskType: "WORKFLOW_TURN",
        fenceToken: turn!.fenceToken,
        expectedLastSeq: turn!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "RECORD_UUID",
            commandId: "root/uuid:0",
            uuid: "11111111-1111-4111-8111-111111111111",
          },
        ],
      }),
    });
    expect(compRes.status).toBe(200);

    const events1 = await streamPromise;
    expect(events1.map((e) => e.id)).toEqual([1, 2, 3, 4]);

    // 3. Reconnect with Last-Event-ID: 2 -> must deliver ONLY seq > 2 (no duplicates!)
    const reconnectEvents = await readSseEvents(`${baseUrl}/v1/runs/${runId}/stream`, {
      headers: { "Last-Event-ID": "2" },
      expectedCount: 2,
      timeoutMs: 4_000,
    });
    expect(reconnectEvents.map((e) => e.id)).toEqual([3, 4]);

    // 4. Kill Redis mid-flight -> verify /readyz stays 200, chronograph_redis_degraded == 1,
    //    and SSE + rate limiting continue working via PostgreSQL/in-memory fallbacks!
    await redisContainer.stop();

    // Wait briefly for ioredis disconnect event
    const degradeDeadline = Date.now() + 5_000;
    let degradedMetrics = "";
    while (Date.now() < degradeDeadline) {
      degradedMetrics = await (await fetch(`${baseUrl}/metrics`)).text();
      if (degradedMetrics.includes("chronograph_redis_degraded 1")) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(degradedMetrics).toContain("chronograph_redis_degraded 1");

    // /readyz MUST stay 200 when Redis is down
    const readyRes = await fetch(`${baseUrl}/readyz`);
    expect(readyRes.status).toBe(200);

    // Open SSE stream while Redis is DOWN, then cancel run -> fallback DB poll delivers WORKFLOW_CANCELED!
    const degradedStream = readSseEvents(`${baseUrl}/v1/runs/${runId}/stream`, {
      headers: { "Last-Event-ID": "4" },
      expectedCount: 1,
      timeoutMs: 5_000,
    });
    await new Promise((r) => setTimeout(r, 100));
    const cancelRes = await fetch(`${baseUrl}/v1/runs/${runId}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Cancel during Redis outage" }),
    });
    expect(cancelRes.status).toBe(200);

    const postCancelEvents = await degradedStream;
    expect(postCancelEvents).toHaveLength(1);
    expect(postCancelEvents[0]!.data.eventType).toBe("WORKFLOW_CANCELED");

    // Verify in-memory rate-limit fallback enforces limit (40/min) while Redis is down
    let saw429 = false;
    for (let i = 0; i < 45; i++) {
      const r = await fetch(`${baseUrl}/v1/runs`);
      if (r.status === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);

    // Avoid unused import lint warning on defaultPayloadCodec
    expect(defaultPayloadCodec.encode({}).v).toBe(1);
  });
});
