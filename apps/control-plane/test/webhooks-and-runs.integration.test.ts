import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import {
  claimTaskBatch,
  completeWorkflowTurn,
  createPgPool,
  runMigrations,
  withTenantTx,
} from "@hrbn/chronograph-db";
import { loadConfig } from "../src/config.js";
import { computeWebhookSignature } from "../src/routes/webhooks.js";
import { buildControlPlaneServer } from "../src/server.js";

function withRole(connUri: string, role: string, password: string): string {
  const url = new URL(connUri);
  url.username = role;
  url.password = password;
  return url.toString();
}

describe("Control Plane Webhooks & Runs Lifecycle Routes (PostgreSQL 17)", () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: pg.Pool;
  let systemPool: pg.Pool;
  let apiPool: pg.Pool;
  let app: FastifyInstance;
  let tenantId: string;
  const webhookSecret = "super-secret-hmac-key";

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const baseUri = container.getConnectionUri();
    adminPool = createPgPool(baseUri, 5);
    await runMigrations(adminPool);
    await adminPool.query("ALTER ROLE chronograph_api WITH LOGIN PASSWORD 'api_pass'");
    await adminPool.query("ALTER ROLE chronograph_system WITH LOGIN PASSWORD 'sys_pass'");
    systemPool = createPgPool(withRole(baseUri, "chronograph_system", "sys_pass"), 5);
    apiPool = createPgPool(withRole(baseUri, "chronograph_api", "api_pass"), 10);

    const t = await systemPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('acme-pay', $1) RETURNING id",
      [webhookSecret],
    );
    tenantId = t.rows[0]!.id;

    const built = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: withRole(baseUri, "chronograph_api", "api_pass"),
        CHRONOGRAPH_AUTH_MODE: "dev",
        CHRONOGRAPH_DEV_WORKER_TOKEN: "dev-token",
        CHRONOGRAPH_DEV_TENANT_ID: tenantId,
        LOG_LEVEL: "silent",
      }),
      apiPool,
    });
    app = built.app;
  });

  afterAll(async () => {
    await app?.close();
    await apiPool?.end();
    await systemPool?.end();
    await adminPool?.end();
    await container?.stop();
  });

  it("verifies HMAC-SHA256 signatures, enforces 5-minute replay window, and deduplicates by idempotency key", async () => {
    const rawBody = JSON.stringify({
      signalName: "payment-settled",
      payload: { wireId: "wire-123" },
    });
    const nowTs = String(Math.floor(Date.now() / 1000));
    const validSig = computeWebhookSignature(webhookSecret, nowTs, rawBody);

    // 1. Invalid HMAC -> 401
    const badSigRes = await app.inject({
      method: "POST",
      url: "/v1/webhooks/acme-pay/signals/wf-hook-1",
      headers: {
        "content-type": "application/json",
        "x-chronograph-timestamp": nowTs,
        "x-chronograph-signature": "sha256=" + "0".repeat(64),
      },
      payload: rawBody,
    });
    expect(badSigRes.statusCode).toBe(401);

    // 2. Expired timestamp (> 5 minutes old) -> 401
    const staleTs = String(Math.floor(Date.now() / 1000) - 600);
    const staleSig = computeWebhookSignature(webhookSecret, staleTs, rawBody);
    const expiredRes = await app.inject({
      method: "POST",
      url: "/v1/webhooks/acme-pay/signals/wf-hook-1",
      headers: {
        "content-type": "application/json",
        "x-chronograph-timestamp": staleTs,
        "x-chronograph-signature": staleSig,
      },
      payload: rawBody,
    });
    expect(expiredRes.statusCode).toBe(401);

    // 3. Valid HMAC -> 202 Accepted (duplicated: false)
    const okRes1 = await app.inject({
      method: "POST",
      url: "/v1/webhooks/acme-pay/signals/wf-hook-1",
      headers: {
        "content-type": "application/json",
        "x-chronograph-timestamp": nowTs,
        "x-chronograph-signature": validSig,
        "x-chronograph-idempotency-key": "hook-idem-1",
      },
      payload: rawBody,
    });
    expect(okRes1.statusCode).toBe(202);
    const body1 = okRes1.json<{ signalId: string; duplicated: boolean }>();
    expect(body1.duplicated).toBe(false);

    // 4. Duplicate idempotency key -> 202 Accepted (duplicated: true, same signalId)
    const okRes2 = await app.inject({
      method: "POST",
      url: "/v1/webhooks/acme-pay/signals/wf-hook-1",
      headers: {
        "content-type": "application/json",
        "x-chronograph-timestamp": nowTs,
        "x-chronograph-signature": validSig,
        "x-chronograph-idempotency-key": "hook-idem-1",
      },
      payload: rawBody,
    });
    expect(okRes2.statusCode).toBe(202);
    const body2 = okRes2.json<{ signalId: string; duplicated: boolean }>();
    expect(body2.duplicated).toBe(true);
    expect(body2.signalId).toBe(body1.signalId);
  });

  it("supports run creation, idempotent replay, conflict detection, cancel cleanup, and unquarantine recovery", async () => {
    // Create run
    const createRes = await app.inject({
      method: "POST",
      url: "/v1/runs",
      payload: {
        workflowName: "vendor-payout",
        workflowId: "wf-life-1",
        queueName: "q-life",
        idempotencyKey: "idem-life-1",
        input: { invoiceId: "inv-1" },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { runId } = createRes.json<{ runId: string; outcome: string }>();

    // Idempotent replay -> 200 same runId
    const replayRes = await app.inject({
      method: "POST",
      url: "/v1/runs",
      payload: {
        workflowName: "vendor-payout",
        workflowId: "wf-life-1",
        queueName: "q-life",
        idempotencyKey: "idem-life-1",
        input: { invoiceId: "inv-1" },
      },
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json<{ runId: string }>().runId).toBe(runId);

    // Active conflict with different idempotency key -> 409
    const conflictRes = await app.inject({
      method: "POST",
      url: "/v1/runs",
      payload: {
        workflowName: "vendor-payout",
        workflowId: "wf-life-1",
        queueName: "q-life",
        idempotencyKey: "idem-life-different",
        input: { invoiceId: "inv-1" },
      },
    });
    expect(conflictRes.statusCode).toBe(409);

    // List & Get run
    const listRes = await app.inject({ method: "GET", url: "/v1/runs?workflowName=vendor-payout" });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json<{ runs: Array<{ id: string }> }>().runs.some((r) => r.id === runId)).toBe(true);

    const getRes = await app.inject({ method: "GET", url: `/v1/runs/${runId}` });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json<{ status: string }>().status).toBe("RUNNING");

    // Cancel cleans up pending tasks and marks CANCELED
    const cancelRes = await app.inject({
      method: "POST",
      url: `/v1/runs/${runId}/cancel`,
      payload: { reason: "Customer requested cancel" },
    });
    expect(cancelRes.statusCode).toBe(200);
    const remainingTasks = await systemPool.query(
      "SELECT id FROM chronograph.task_queue WHERE run_id = $1 AND status = 'PENDING'",
      [runId],
    );
    expect(remainingTasks.rows).toHaveLength(0);

    // Quarantine + Unquarantine recovery
    const createQ = await app.inject({
      method: "POST",
      url: "/v1/runs",
      payload: {
        workflowName: "vendor-payout",
        workflowId: "wf-quar-1",
        queueName: "q-quar",
        input: { invoiceId: "inv-q" },
      },
    });
    const qRunId = createQ.json<{ runId: string }>().runId;

    const [turn] = await withTenantTx(apiPool, tenantId, (c) =>
      claimTaskBatch(c, {
        tenantId,
        namespace: "default",
        queueName: "q-quar",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-q",
      }),
    );

    await withTenantTx(apiPool, tenantId, (c) =>
      completeWorkflowTurn(c, turn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn!.fenceToken,
        expectedLastSeq: turn!.lastSeq,
        workerBuildId: "v2-bad",
        outcome: "QUARANTINE",
        hasRaceResolution: false,
        commands: [],
        quarantineDiff: {
          seq: 2,
          commandId: "root/act:0:add",
          expected: "ACTIVITY_SCHEDULED(double)",
          actual: "ACTIVITY_SCHEDULED(add)",
          originalBuildId: "v1",
          replayBuildId: "v2-bad",
        },
      }),
    );

    const unqRes = await app.inject({
      method: "POST",
      url: `/v1/runs/${qRunId}/unquarantine`,
      payload: { reason: "Rolled back bad deploy" },
    });
    expect(unqRes.statusCode).toBe(200);

    const afterUnq = await app.inject({ method: "GET", url: `/v1/runs/${qRunId}` });
    expect(afterUnq.json<{ status: string }>().status).toBe("RUNNING");
    const unqEvents = await app.inject({ method: "GET", url: `/v1/runs/${qRunId}/events` });
    expect(
      unqEvents.json<{ events: Array<{ eventType: string }> }>().events.some(
        (e) => e.eventType === "WORKFLOW_UNQUARANTINED",
      ),
    ).toBe(true);
  });
});
