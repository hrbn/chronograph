import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { defaultPayloadCodec } from "@chronograph/protocol";
import {
  claimTaskBatch,
  completeActivityTask,
  completeWorkflowTurn,
  createPgPool,
  createShadowFork,
  listRunEvents,
  listWorkflowRuns,
  runMigrations,
  sweepDueTimersBatch,
  withTenantTx,
} from "../src/index.js";

describe("@chronograph/db fencing, immutability, RLS, and forks (PostgreSQL 17)", () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: pg.Pool;
  let apiPool: pg.Pool;
  let systemPool: pg.Pool;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const baseUrl = container.getConnectionUri();
    adminPool = createPgPool(baseUrl, 5);
    await runMigrations(adminPool);

    const parsed = new URL(baseUrl);
    const apiUrl = new URL(baseUrl);
    apiUrl.username = "chronograph_api";
    apiUrl.password = "chronograph_api_dev";
    apiPool = createPgPool(apiUrl.toString(), 10);

    const sysUrl = new URL(baseUrl);
    sysUrl.username = "chronograph_system";
    sysUrl.password = "chronograph_system_dev";
    systemPool = createPgPool(sysUrl.toString(), 10);

    const aRes = await adminPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('tenant-a', 'sec-a') RETURNING id",
    );
    const bRes = await adminPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('tenant-b', 'sec-b') RETURNING id",
    );
    tenantA = aRes.rows[0]!.id;
    tenantB = bRes.rows[0]!.id;
    void parsed;
  }, 120_000);

  afterAll(async () => {
    await apiPool?.end();
    await systemPool?.end();
    await adminPool?.end();
    await container?.stop();
  });

  it("enforces fail-closed FORCE RLS isolating Tenant A from Tenant B", async () => {
    const input = defaultPayloadCodec.encode({ invoiceId: "inv-1" });
    const startRes = await apiPool.query<{ run_id: string; outcome: string }>(
      "SELECT * FROM chronograph.start_run_v1($1, 'default', 'vendor-payout', 'wf-rls-1', 'payments', 'idem-rls-1', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(input)],
    );
    expect(startRes.rows[0]?.outcome).toBe("CREATED");

    // Without app.tenant_id set, chronograph_api sees 0 rows
    const noTenant = await apiPool.query("SELECT id FROM chronograph.workflow_runs");
    expect(noTenant.rows).toHaveLength(0);

    // Tenant B sees 0 of Tenant A's runs
    const bRuns = await withTenantTx(apiPool, tenantB, (c) => listWorkflowRuns(c));
    expect(bRuns).toHaveLength(0);

    // Tenant A sees its run
    const aRuns = await withTenantTx(apiPool, tenantA, (c) => listWorkflowRuns(c));
    expect(aRuns.some((r) => r.id === startRes.rows[0]!.run_id)).toBe(true);
  });

  it("enforces append-only immutability on workflow_events", async () => {
    const input = defaultPayloadCodec.encode({ invoiceId: "inv-imm" });
    const startRes = await adminPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'vendor-payout', 'wf-imm', 'payments', 'idem-imm', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(input)],
    );
    const runId = startRes.rows[0]!.run_id;

    await expect(
      adminPool.query("UPDATE chronograph.workflow_events SET event_type = 'HACKED' WHERE run_id = $1", [runId]),
    ).rejects.toThrow(/strictly append-only/);

    await expect(
      adminPool.query("DELETE FROM chronograph.workflow_events WHERE run_id = $1", [runId]),
    ).rejects.toThrow(/strictly append-only/);
  });

  it("rejects zombie worker commits holding a stale fence_token and prevents duplicate ACTIVITY_COMPLETED", async () => {
    const input = defaultPayloadCodec.encode({ invoiceId: "inv-fence" });
    const startRes = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'vendor-payout', 'wf-fence', 'payments-fence', 'idem-fence', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(input)],
    );
    const runId = startRes.rows[0]!.run_id;

    // Claim turn and schedule 1 activity
    const turns = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "payments-fence",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "worker-1",
      }),
    );
    const turn = turns.find((t) => t.runId === runId)!;
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, turn.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn.fenceToken,
        expectedLastSeq: turn.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/act:0:fetch-invoice",
            activityName: "fetch-invoice",
            input: defaultPayloadCodec.encode({ invoiceId: "inv-fence" }),
            maxAttempts: 3,
            timeoutMs: 10_000,
          },
        ],
      }),
    );

    // Worker A claims activity
    const actClaimA = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "payments-fence",
        queueMode: "live",
        taskType: "ACTIVITY",
        limit: 1,
        leaseDurationMs: 5_000,
        workerId: "worker-A",
      }),
    );
    const taskA = actClaimA[0]!;

    // Simulate lease expiry & Worker B reclaiming (incrementing fence_token)
    await systemPool.query(
      "UPDATE chronograph.task_queue SET status = 'PENDING', leased_until = NULL, available_at = now() - interval '1 second' WHERE id = $1",
      [taskA.id],
    );
    const actClaimB = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "payments-fence",
        queueMode: "live",
        taskType: "ACTIVITY",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "worker-B",
      }),
    );
    const taskB = actClaimB[0]!;
    expect(Number(taskB.fenceToken)).toBe(Number(taskA.fenceToken) + 1);

    // Zombie Worker A tries to commit with stale fence_token -> rejected
    const zombieRes = await withTenantTx(apiPool, tenantA, (c) =>
      completeActivityTask(c, taskA.id, {
        taskType: "ACTIVITY",
        fenceToken: taskA.fenceToken,
        workerBuildId: "v1",
        output: defaultPayloadCodec.encode({ stale: true }),
      }),
    );
    expect(zombieRes.ok).toBe(false);
    expect(zombieRes.conflict).toBe("FENCE_MISMATCH");

    // Worker B commits cleanly
    const liveRes = await withTenantTx(apiPool, tenantA, (c) =>
      completeActivityTask(c, taskB.id, {
        taskType: "ACTIVITY",
        fenceToken: taskB.fenceToken,
        workerBuildId: "v1",
        output: defaultPayloadCodec.encode({ fresh: true }),
      }),
    );
    expect(liveRes.ok).toBe(true);

    const events = await withTenantTx(apiPool, tenantA, (c) => listRunEvents(c, runId));
    const completed = events.filter((e) => e.eventType === "ACTIVITY_COMPLETED");
    expect(completed).toHaveLength(1);

    // Also test disjoint CoW shadow fork with step override at completed seq
    const completedSeq = completed[0]!.seq;
    const fork = await withTenantTx(apiPool, tenantA, (c) =>
      createShadowFork(c, {
        parentRunId: runId,
        forkedFromSeq: completedSeq,
        actorId: "operator-1",
        stepOverride: defaultPayloadCodec.encode({ fresh: false, overridden: true }),
      }),
    );
    const forkEvents = await withTenantTx(apiPool, tenantA, (c) => listRunEvents(c, fork.runId));
    const forkCompleted = forkEvents.find((e) => e.seq === completedSeq);
    expect(forkCompleted?.eventType).toBe("ACTIVITY_COMPLETED");
    if (forkCompleted?.eventType === "ACTIVITY_COMPLETED") {
      expect(defaultPayloadCodec.decode(forkCompleted.payload.output)).toEqual({
        fresh: false,
        overridden: true,
      });
    }

    // Verify original run history remains untouched
    const origEvents = await withTenantTx(apiPool, tenantA, (c) => listRunEvents(c, runId));
    const origCompleted = origEvents.find((e) => e.seq === completedSeq);
    if (origCompleted?.eventType === "ACTIVITY_COMPLETED") {
      expect(defaultPayloadCodec.decode(origCompleted.payload.output)).toEqual({ fresh: true });
    }
  });

  it("handles duplicate idempotencyKey and active workflowId collisions without poisoning caller tx (25P02)", async () => {
    const client = await apiPool.connect();
    try {
      await client.query("BEGIN");
      const input = defaultPayloadCodec.encode({ x: 1 });
      const r1 = await client.query<{ run_id: string; outcome: string }>(
        "SELECT * FROM chronograph.start_run_v1($1, 'default', 'w', 'wf-dup', 'payments', 'idem-dup', $2::jsonb, NULL)",
        [tenantA, JSON.stringify(input)],
      );
      expect(r1.rows[0]?.outcome).toBe("CREATED");

      // Duplicate idempotency key inside same transaction does NOT abort tx
      const r2 = await client.query<{ run_id: string; outcome: string }>(
        "SELECT * FROM chronograph.start_run_v1($1, 'default', 'w', 'wf-dup', 'payments', 'idem-dup', $2::jsonb, NULL)",
        [tenantA, JSON.stringify(input)],
      );
      expect(r2.rows[0]?.outcome).toBe("IDEMPOTENT_REPLAY");
      expect(r2.rows[0]?.run_id).toBe(r1.rows[0]?.run_id);

      // Different idempotency key colliding on active workflowId also does NOT abort tx
      const r3 = await client.query<{ run_id: string; outcome: string }>(
        "SELECT * FROM chronograph.start_run_v1($1, 'default', 'w', 'wf-dup', 'payments', 'idem-other', $2::jsonb, NULL)",
        [tenantA, JSON.stringify(input)],
      );
      expect(r3.rows[0]?.outcome).toBe("ACTIVE_CONFLICT");

      await client.query("COMMIT");
    } finally {
      client.release();
    }
  });

  it("fires due timers using the two-phase lock-order-safe sweeper", async () => {
    const input = defaultPayloadCodec.encode({});
    const startRes = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'w', 'wf-timer', 'payments', 'idem-timer', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(input)],
    );
    const runId = startRes.rows[0]!.run_id;

    // Drain initial turn by starting an already-due timer
    const turns = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "payments",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 10,
        leaseDurationMs: 10_000,
        workerId: "w-timer",
      }),
    );
    const turn = turns.find((t) => t.runId === runId)!;
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, turn.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn.fenceToken,
        expectedLastSeq: turn.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "START_TIMER",
            commandId: "root/sleep:0:t1",
            timerKey: "t1",
            kind: "SLEEP",
            fireAt: new Date(Date.now() - 1_000).toISOString(),
          },
        ],
      }),
    );

    const swept = await sweepDueTimersBatch(systemPool, 100);
    expect(swept.firedCount).toBeGreaterThanOrEqual(1);

    const events = await withTenantTx(apiPool, tenantA, (c) => listRunEvents(c, runId));
    expect(events.some((e) => e.eventType === "TIMER_FIRED")).toBe(true);
  });
});
