import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { createPgPool, getWorkflowRun, listRunEvents, runMigrations, withTenantTx } from "@hrbn/chronograph-db";
import { NonRetryableError } from "@hrbn/chronograph-protocol";
import { defineActivity, defineWorkflow } from "@hrbn/chronograph-sdk";
import { ChronographWorker, HttpWorkerTransport } from "@hrbn/chronograph-worker";
import { loadConfig } from "../src/config.js";
import type { EcsChaosClient } from "../src/routes/demo-chaos.js";
import { buildControlPlaneServer } from "../src/server.js";

function withRole(connUri: string, role: string, password: string): string {
  const url = new URL(connUri);
  url.username = role;
  url.password = password;
  return url.toString();
}

describe("Disjoint CoW Forking, Shadow Isolation & ECS Kill-Worker Routes (PostgreSQL 17)", () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: pg.Pool;
  let apiPool: pg.Pool;
  let app: FastifyInstance;
  let baseUrl: string;
  let tenantId: string;
  let stopTaskSpy: ReturnType<typeof vi.fn>;

  const fetchInvoice = defineActivity({
    name: "fetch-invoice",
    allowInShadow: true,
    retry: { maxAttempts: 1 },
    input: z.object({ invoiceId: z.string(), iban: z.string() }),
    output: z.object({ invoiceId: z.string(), iban: z.string(), amountCents: z.number() }),
    async run(_ctx, inp) {
      return { invoiceId: inp.invoiceId, iban: inp.iban, amountCents: 150_000 };
    },
  });

  const disburseFunds = defineActivity({
    name: "disburse-funds",
    allowInShadow: false,
    retry: { maxAttempts: 1 },
    input: z.object({ invoiceId: z.string(), iban: z.string(), amountCents: z.number() }),
    output: z.object({ transferId: z.string() }),
    async run(_ctx, inp) {
      if (!inp.iban.startsWith("DE")) {
        throw new NonRetryableError(`Bad IBAN: ${inp.iban}`);
      }
      return { transferId: `tx-${inp.invoiceId}` };
    },
  });

  const payoutWf = defineWorkflow({
    name: "fork-demo-payout",
    queue: "fork-q",
    input: z.object({ invoiceId: z.string(), iban: z.string(), needApproval: z.boolean().optional() }),
    async run(ctx, inp) {
      const inv = await ctx.activity(fetchInvoice, { invoiceId: inp.invoiceId, iban: inp.iban });
      if (inp.needApproval) {
        await ctx.waitForApproval("cfo-approval", {
          requiredRole: "finance_approver",
          requirePasskey: false,
          payload: inv,
        });
      }
      const res = await ctx.activity(disburseFunds, inv);
      return { transferId: res.transferId, iban: inv.iban };
    },
  });

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const baseConn = container.getConnectionUri();
    adminPool = createPgPool(baseConn, 5);
    await runMigrations(adminPool);
    await adminPool.query("ALTER ROLE chronograph_api WITH LOGIN PASSWORD 'api_pass'");
    apiPool = createPgPool(withRole(baseConn, "chronograph_api", "api_pass"), 15);

    tenantId = (
      await adminPool.query<{ id: string }>(
        "INSERT INTO chronograph.tenants (slug) VALUES ('fork-tenant') RETURNING id",
      )
    ).rows[0]!.id;

    stopTaskSpy = vi.fn(async () => {});
    const mockEcs: EcsChaosClient = {
      async listWorkerTasks() {
        return [
          {
            taskArn: "arn:aws:ecs:us-east-1:000000000000:task/chronograph-cluster/worker-task-111",
            taskId: "worker-task-111",
            lastStatus: "RUNNING",
            startedAt: new Date().toISOString(),
            containerName: "worker-live",
          },
        ];
      },
      stopTask: stopTaskSpy,
    };

    const built = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: withRole(baseConn, "chronograph_api", "api_pass"),
        CHRONOGRAPH_AUTH_MODE: "dev",
        CHRONOGRAPH_DEV_WORKER_TOKEN: "fork-worker-token",
        CHRONOGRAPH_DEV_TENANT_ID: tenantId,
        ENABLE_DEMO_CHAOS: "true",
        ECS_CLUSTER_NAME: "chronograph-cluster",
        ECS_WORKER_SERVICE_NAME: "worker-live",
        LOG_LEVEL: "silent",
      }),
      apiPool,
      ecsClient: mockEcs,
    });
    app = built.app;
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await apiPool?.end();
    await adminPool?.end();
    await container?.stop();
  });

  async function waitForTerminal(runId: string, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const r = await withTenantTx(apiPool, tenantId, (c) => getWorkflowRun(c, runId));
      if (r && (r.status === "COMPLETED" || r.status === "FAILED")) {
        return r;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error(`Timed out waiting for run ${runId} to terminate`);
  }

  it("supports fork-from-step-N with payload override + mocked activity, multi-level fork clamping, fail-closed shadow unmocked activity, shadow approval isolation, and diff view", async () => {
    const makeWorker = (mode: "live" | "shadow") =>
      new ChronographWorker({
        transport: new HttpWorkerTransport({
          baseUrl,
          getHeaders: async () => ({
            authorization: "Bearer fork-worker-token",
            "x-chronograph-tenant-id": tenantId,
            "x-chronograph-queues": "fork-q",
            "x-chronograph-queue-mode": mode,
          }),
        }),
        queueName: "fork-q",
        queueMode: mode,
        workerId: `w-${mode}`,
        workflows: [payoutWf],
        activities: [fetchInvoice, disburseFunds],
        pollWaitMs: 200,
      });

    const liveWorker = makeWorker("live");
    const shadowWorker = makeWorker("shadow");
    liveWorker.start();
    shadowWorker.start();

    try {
      // 1. Live run fails at disburse-funds because IBAN is malformed
      const startRes = await app.inject({
        method: "POST",
        url: "/v1/runs",
        payload: {
          workflowName: "fork-demo-payout",
          workflowId: "wf-fork-parent-1",
          queueName: "fork-q",
          input: { invoiceId: "inv-1", iban: "BAD-IBAN" },
        },
      });
      expect(startRes.statusCode).toBe(201);
      const { runId: parentId } = startRes.json<{ runId: string }>();

      const parentFinal = await waitForTerminal(parentId);
      expect(parentFinal.status).toBe("FAILED");

      const parentEvents = await withTenantTx(apiPool, tenantId, (c) => listRunEvents(c, parentId));
      const fetchCompleted = parentEvents.find(
        (e) => e.eventType === "ACTIVITY_COMPLETED" && e.payload.activityName === "fetch-invoice",
      )!;
      expect(fetchCompleted).toBeDefined();

      // 1b. Forking at a mid-turn/open-command event (ACTIVITY_SCHEDULED) MUST be rejected with 400
      const fetchScheduled = parentEvents.find((e) => e.eventType === "ACTIVITY_SCHEDULED")!;
      const badCutRes = await app.inject({
        method: "POST",
        url: `/v1/runs/${parentId}/fork`,
        payload: { forkedFromSeq: fetchScheduled.seq },
      });
      expect(badCutRes.statusCode).toBe(400);

      // 2. Shadow fork WITHOUT mocking disburse-funds -> MUST fail closed with UnmockedShadowActivityError!
      const unmockedForkRes = await app.inject({
        method: "POST",
        url: `/v1/runs/${parentId}/fork`,
        payload: {
          forkedFromSeq: fetchCompleted.seq,
          stepOverride: { invoiceId: "inv-1", iban: "DE89370400440532013000", amountCents: 150_000 },
          reason: "Testing fail-closed shadow safety",
        },
      });
      expect(unmockedForkRes.statusCode).toBe(201);
      const { runId: unmockedForkId } = unmockedForkRes.json<{ runId: string }>();
      const unmockedFinal = await waitForTerminal(unmockedForkId);
      expect(unmockedFinal.status).toBe("FAILED");
      const unmockedEvents = await withTenantTx(apiPool, tenantId, (c) =>
        listRunEvents(c, unmockedForkId),
      );
      const actFail = unmockedEvents.find((e) => e.eventType === "ACTIVITY_FAILED");
      expect(actFail?.eventType).toBe("ACTIVITY_FAILED");
      if (actFail?.eventType === "ACTIVITY_FAILED") {
        expect(actFail.payload.error.code).toBe("UNMOCKED_SHADOW_ACTIVITY");
      }

      // 3. Shadow fork WITH payload override + mocked disburse-funds -> SUCCEEDS while parent stays FAILED!
      const fixedForkRes = await app.inject({
        method: "POST",
        url: `/v1/runs/${parentId}/fork`,
        payload: {
          forkedFromSeq: fetchCompleted.seq,
          stepOverride: { invoiceId: "inv-1", iban: "DE89370400440532013000", amountCents: 150_000 },
          activityMocks: {
            "disburse-funds": { output: { transferId: "mock-tx-inv-1" } },
          },
          reason: "Fixed IBAN and mocked bank disbursement",
        },
      });
      expect(fixedForkRes.statusCode).toBe(201);
      const { runId: fixedForkId } = fixedForkRes.json<{ runId: string }>();
      const fixedFinal = await waitForTerminal(fixedForkId);
      expect(fixedFinal.status).toBe("COMPLETED");
      expect(fixedFinal.isShadow).toBe(true);

      // Verify side-by-side diff endpoint highlights DIVERGED fetch-invoice & COMPLETED vs FAILED
      const diffRes = await app.inject({
        method: "GET",
        url: `/v1/runs/${parentId}/diff/${fixedForkId}`,
      });
      expect(diffRes.statusCode).toBe(200);
      const diff = diffRes.json<{ entries: Array<{ status: string; eventType: string }> }>();
      expect(
        diff.entries.some((e) => e.eventType === "ACTIVITY_COMPLETED" && e.status === "DIVERGED"),
      ).toBe(true);

      // 4. Multi-level fork-of-a-fork clamping at an EARLIER seq (must not produce inverted segment ranges)
      const grandchildRes = await app.inject({
        method: "POST",
        url: `/v1/runs/${fixedForkId}/fork`,
        payload: {
          forkedFromSeq: fetchCompleted.seq,
          stepOverride: { invoiceId: "inv-1", iban: "DE99000000000000000000", amountCents: 150_000 },
          activityMocks: {
            "disburse-funds": { output: { transferId: "mock-tx-grandchild" } },
          },
          reason: "Grandchild fork-of-fork clamping check",
        },
      });
      expect(grandchildRes.statusCode).toBe(201);
      const { runId: grandchildId } = grandchildRes.json<{ runId: string }>();
      const grandchildFinal = await waitForTerminal(grandchildId);
      expect(grandchildFinal.status).toBe("COMPLETED");

      // Verify parent history is completely untouched
      const parentAfter = await withTenantTx(apiPool, tenantId, (c) => getWorkflowRun(c, parentId));
      expect(parentAfter?.status).toBe("FAILED");
      const parentEventsAfter = await withTenantTx(apiPool, tenantId, (c) =>
        listRunEvents(c, parentId),
      );
      expect(parentEventsAfter.length).toBe(parentEvents.length);

      // 5. Shadow approval isolation: shadow run approval has is_shadow=true and is hidden from live GET /v1/approvals
      const apprParentRes = await app.inject({
        method: "POST",
        url: "/v1/runs",
        payload: {
          workflowName: "fork-demo-payout",
          workflowId: "wf-shadow-appr-parent",
          queueName: "fork-q",
          input: { invoiceId: "inv-appr", iban: "DE89370400440532013000", needApproval: true },
        },
      });
      const { runId: apprParentId } = apprParentRes.json<{ runId: string }>();
      // Wait for parent to suspend on approval
      let parentApprEvents = await withTenantTx(apiPool, tenantId, (c) =>
        listRunEvents(c, apprParentId),
      );
      const deadline = Date.now() + 8_000;
      while (!parentApprEvents.some((e) => e.eventType === "APPROVAL_REQUESTED") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
        parentApprEvents = await withTenantTx(apiPool, tenantId, (c) =>
          listRunEvents(c, apprParentId),
        );
      }
      const apprFetchDone = parentApprEvents.find(
        (e) => e.eventType === "ACTIVITY_COMPLETED" && e.payload.activityName === "fetch-invoice",
      )!;
      const shadowApprFork = await app.inject({
        method: "POST",
        url: `/v1/runs/${apprParentId}/fork`,
        payload: {
          forkedFromSeq: apprFetchDone.seq,
          activityMocks: { "disburse-funds": { output: { transferId: "mock-tx" } } },
        },
      });
      expect(shadowApprFork.statusCode).toBe(201);
      const { runId: shadowApprRunId } = shadowApprFork.json<{ runId: string }>();

      // Wait for shadow run to create its shadow approval_requests row
      const shadowDeadline = Date.now() + 8_000;
      let shadowApprCount = 0;
      while (Date.now() < shadowDeadline) {
        const rows = await adminPool.query<{ is_shadow: boolean }>(
          "SELECT is_shadow FROM chronograph.approval_requests WHERE run_id = $1",
          [shadowApprRunId],
        );
        if (rows.rows.length > 0) {
          expect(rows.rows[0]!.is_shadow).toBe(true);
          shadowApprCount = rows.rows.length;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(shadowApprCount).toBe(1);

      // Default GET /v1/approvals MUST exclude shadow approvals
      const inboxRes = await app.inject({ method: "GET", url: "/v1/approvals" });
      expect(inboxRes.statusCode).toBe(200);
      const inbox = inboxRes.json<{ approvals: Array<{ runId: string; isShadow: boolean }> }>();
      expect(inbox.approvals.some((a) => a.runId === shadowApprRunId)).toBe(false);
      expect(inbox.approvals.some((a) => a.runId === apprParentId)).toBe(true);
    } finally {
      await Promise.all([liveWorker.stop(), shadowWorker.stop()]);
    }
  });

  it("validates ECS taskId strictly against worker-live service and rejects non-worker tasks with 403", async () => {
    const listRes = await app.inject({ method: "GET", url: "/v1/demo/workers" });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json<{ enabled: boolean; workers: Array<{ taskId: string }> }>();
    expect(listBody.enabled).toBe(true);
    expect(listBody.workers.map((w) => w.taskId)).toEqual(["worker-task-111"]);

    // Non-worker task ID (e.g., control-plane or postgres) MUST be rejected with 403
    const forbiddenKill = await app.inject({
      method: "POST",
      url: "/v1/demo/workers/control-plane-task-999/kill",
    });
    expect(forbiddenKill.statusCode).toBe(403);
    expect(stopTaskSpy).not.toHaveBeenCalled();

    // Authorized worker task ID succeeds and invokes StopTask
    const okKill = await app.inject({
      method: "POST",
      url: "/v1/demo/workers/worker-task-111/kill",
    });
    expect(okKill.statusCode).toBe(200);
    expect(stopTaskSpy).toHaveBeenCalledTimes(1);
    expect(stopTaskSpy).toHaveBeenCalledWith(
      "chronograph-cluster",
      "arn:aws:ecs:us-east-1:000000000000:task/chronograph-cluster/worker-task-111",
      expect.stringContaining("Chronograph Demo Kill-Worker"),
    );
  });
});
