import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { z } from "zod";
import { createPgPool, getWorkflowRun, runMigrations, withTenantTx } from "@hrbn/chronograph-db";
import { defineActivity, defineWorkflow } from "@hrbn/chronograph-sdk";
import { fromPg, startWorkflowInTx } from "@hrbn/chronograph-sdk/pg-tx";
import { ChronographWorker, HttpWorkerTransport } from "@hrbn/chronograph-worker";
import { loadConfig } from "../src/config.js";
import { buildControlPlaneServer } from "../src/server.js";

describe("Control Plane Worker RPC + ChronographWorker end-to-end (Phase 1)", () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: pg.Pool;
  let apiPool: pg.Pool;
  let tenantId: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const baseConn = container.getConnectionUri();
    adminPool = createPgPool(baseConn, 5);
    await runMigrations(adminPool);
    await adminPool.query("ALTER ROLE chronograph_api WITH LOGIN PASSWORD 'api_test_pass'");

    const apiConn = new URL(baseConn);
    apiConn.username = "chronograph_api";
    apiConn.password = "api_test_pass";
    apiPool = createPgPool(apiConn.toString(), 15);

    const t = await adminPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug) VALUES ('e2e-phase1') RETURNING id",
    );
    tenantId = t.rows[0]!.id;

    const { app } = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: apiConn.toString(),
        CHRONOGRAPH_AUTH_MODE: "dev",
        CHRONOGRAPH_DEV_WORKER_TOKEN: "test-secret",
        LOG_LEVEL: "silent",
      }),
      apiPool,
    });
    const addr = await app.listen({ port: 0, host: "127.0.0.1" });
    baseUrl = addr;
    closeServer = () => app.close();
  }, 120_000);

  afterAll(async () => {
    await closeServer?.();
    await apiPool?.end();
    await adminPool?.end();
    await container?.stop();
  });

  it("executes a parallel ctx.all workflow end-to-end strictly through HTTP Worker RPC", async () => {
    const fetchInvoice = defineActivity({
      name: "fetch-invoice",
      input: z.object({ invoiceId: z.string() }),
      output: z.object({ id: z.string(), cents: z.number().int() }),
      async run(_ctx, inp) {
        return { id: inp.invoiceId, cents: 42_000 };
      },
    });

    const checkSanctions = defineActivity({
      name: "check-sanctions",
      input: z.object({ invoiceId: z.string() }),
      output: z.object({ cleared: z.boolean() }),
      async run() {
        return { cleared: true };
      },
    });

    const payoutWf = defineWorkflow({
      name: "phase1-payout",
      queue: "payments",
      input: z.object({ invoiceId: z.string() }),
      async run(ctx, inp) {
        const { inv, sanc } = await ctx.all({
          inv: (c) => c.activity(fetchInvoice, { invoiceId: inp.invoiceId }),
          sanc: (c) => c.activity(checkSanctions, { invoiceId: inp.invoiceId }),
        });
        const at = (await ctx.now()).toISOString();
        return { id: inv.id, cents: inv.cents, cleared: sanc.cleared, at };
      },
    });

    // Trigger inside a PostgreSQL transaction via @hrbn/chronograph-sdk/pg-tx
    const c = await adminPool.connect();
    let runId: string;
    try {
      await c.query("BEGIN");
      const started = await startWorkflowInTx(payoutWf, { invoiceId: "inv-77" }, {
        tx: fromPg(c),
        tenantId,
        workflowId: "wf-phase1-77",
        idempotencyKey: "idem-77",
      });
      expect(started.outcome).toBe("CREATED");
      runId = started.runId!;
      await c.query("COMMIT");
    } finally {
      c.release();
    }

    // Reject unauthorized queue claim (403)
    const badTransport = new HttpWorkerTransport({
      baseUrl,
      getHeaders: async () => ({
        authorization: "Bearer test-secret",
        "x-chronograph-tenant-id": tenantId,
        "x-chronograph-queues": "other-queue",
      }),
    });
    await expect(
      badTransport.claimTasks({
        queueName: "payments",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 5_000,
        waitMs: 0,
        workerId: "bad-w",
      }),
    ).rejects.toThrow(/403/);
    await badTransport.close();

    // Start HTTP-only worker on payments queue
    const transport = new HttpWorkerTransport({
      baseUrl,
      getHeaders: async () => ({
        authorization: "Bearer test-secret",
        "x-chronograph-tenant-id": tenantId,
        "x-chronograph-namespace": "default",
        "x-chronograph-queues": "payments",
        "x-chronograph-queue-mode": "live",
        "x-chronograph-build-id": "phase1-test",
      }),
    });

    const worker = new ChronographWorker({
      transport,
      queueName: "payments",
      workflows: [payoutWf],
      activities: [fetchInvoice, checkSanctions],
      pollWaitMs: 250,
      leaseDurationMs: 10_000,
    });
    worker.start();

    try {
      let status = "RUNNING";
      for (let i = 0; i < 40; i++) {
        const run = await withTenantTx(apiPool, tenantId, (cl) => getWorkflowRun(cl, runId));
        if (run && run.status === "COMPLETED") {
          status = run.status;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(status).toBe("COMPLETED");
    } finally {
      await worker.stop();
    }
  });

  it("enforces 256 KiB payload limits on /complete and /fail, and reports /readyz 503 in oidc mode without JWT signing key", async () => {
    const oversizedStr = "x".repeat(270_000);
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer test-secret",
      "x-chronograph-tenant-id": tenantId,
      "x-chronograph-namespace": "default",
      "x-chronograph-queues": "payments",
      "x-chronograph-queue-mode": "live",
    };

    const compRes = await fetch(`${baseUrl}/v1/worker/tasks/1/complete`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskType: "ACTIVITY",
        fenceToken: "1",
        workerBuildId: "v1",
        output: { v: 1, encoding: "superjson", data: oversizedStr },
      }),
    });
    expect(compRes.status).toBe(413);

    const failRes = await fetch(`${baseUrl}/v1/worker/tasks/1/fail`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        fenceToken: "1",
        workerBuildId: "v1",
        retryable: false,
        error: { name: "Error", message: oversizedStr, code: "ACTIVITY_ERROR", retryable: false },
      }),
    });
    expect(failRes.status).toBe(413);

    // OIDC mode without CHRONOGRAPH_JWT_ACTIVE_KEY must mark /readyz as 503 (never mint per-replica ephemeral keys)
    const { app: oidcApp } = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: container.getConnectionUri(),
        CHRONOGRAPH_AUTH_MODE: "oidc",
        CHRONOGRAPH_SESSION_SECRET: "worker-rpc-oidc-test-session-secret-0123",
        LOG_LEVEL: "silent",
      }),
      apiPool,
    });
    try {
      const readyRes = await oidcApp.inject({ method: "GET", url: "/readyz" });
      expect(readyRes.statusCode).toBe(503);
    } finally {
      await oidcApp.close();
    }
  });
});
