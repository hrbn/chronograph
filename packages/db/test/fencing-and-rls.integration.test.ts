import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { defaultPayloadCodec, ForkValidationError } from "@hrbn/chronograph-protocol";
import {
  assertRunInWorkerScope,
  cancelWorkflowRun,
  claimTaskBatch,
  completeActivityTask,
  completeWorkflowTurn,
  countActiveLeasesByWorker,
  createKyselyDb,
  createPgPool,
  createShadowFork,
  failTask,
  findActiveLiveRunByWorkflowId,
  heartbeatTask,
  listApprovals,
  listRunEvents,
  listWorkflowRuns,
  lookupOidcUser,
  lookupTenantWebhook,
  lookupWorkerClient,
  releaseTask,
  resolveApprovalDecision,
  runMigrations,
  signalWorkflowRun,
  startWorkflowRun,
  sweepDueTimersBatch,
  sweepExpiredLeasesBatch,
  sweepUnconsumedSignalsBatch,
  unquarantineWorkflowRun,
  withSystemTx,
  withTenantTx,
} from "../src/index.js";

describe("@hrbn/chronograph-db fencing, immutability, RLS, and forks (PostgreSQL 17)", () => {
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
    await adminPool.query("ALTER ROLE chronograph_api WITH LOGIN PASSWORD 'api_test_pass'");
    await adminPool.query("ALTER ROLE chronograph_system WITH LOGIN PASSWORD 'sys_test_pass'");

    const apiUrl = new URL(baseUrl);
    apiUrl.username = "chronograph_api";
    apiUrl.password = "api_test_pass";
    apiPool = createPgPool(apiUrl.toString(), 10);

    const sysUrl = new URL(baseUrl);
    sysUrl.username = "chronograph_system";
    sysUrl.password = "sys_test_pass";
    systemPool = createPgPool(sysUrl.toString(), 10);

    const aRes = await adminPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('tenant-a', 'sec-a') RETURNING id",
    );
    const bRes = await adminPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('tenant-b', 'sec-b') RETURNING id",
    );
    tenantA = aRes.rows[0]!.id;
    tenantB = bRes.rows[0]!.id;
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

  it("retires canceled leases on expiry, blocks late activity failures from restarting finished/quarantined runs, persists timeoutMs, and computes per-activity shadow invocation indices", async () => {
    const input = defaultPayloadCodec.encode({ ok: true });
    const startRes = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'w-guards', 'wf-guards-1', 'q-guards', 'idem-guards-1', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(input)],
    );
    const runId = startRes.rows[0]!.run_id;

    // 1. Schedule two parallel activities with custom timeoutMs=1234
    const [turn1] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-guards",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-g1",
      }),
    );
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, turn1!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn1!.fenceToken,
        expectedLastSeq: turn1!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/all:0/branch:a/act:0:act-a",
            activityName: "act-a",
            input,
            maxAttempts: 3,
            timeoutMs: 1234,
          },
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/all:0/branch:b/act:0:act-b",
            activityName: "act-b",
            input,
            maxAttempts: 3,
            timeoutMs: 4321,
          },
        ],
      }),
    );

    const acts = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-guards",
        queueMode: "live",
        taskType: "ACTIVITY",
        limit: 5,
        leaseDurationMs: 10_000,
        workerId: "w-g1",
      }),
    );
    expect(acts).toHaveLength(2);
    const actA = acts.find((a) => a.activityName === "act-a")!;
    const actB = acts.find((a) => a.activityName === "act-b")!;
    expect(actA.timeoutMs).toBe(1234);
    expect(actB.timeoutMs).toBe(4321);

    // 2. Mark actA cancel_requested=true and expire its lease -> reaper MUST retire (delete) it, NOT retry or DLQ
    await adminPool.query(
      "UPDATE chronograph.task_queue SET cancel_requested = true, leased_until = now() - interval '5 seconds' WHERE id = $1",
      [actA.id],
    );
    const reaped = await sweepExpiredLeasesBatch(systemPool, 100);
    expect(reaped.reclaimedCount).toBe(0);
    expect(reaped.deadLetteredCount).toBe(0);
    const actARemaining = await adminPool.query("SELECT id FROM chronograph.task_queue WHERE id = $1", [actA.id]);
    expect(actARemaining.rows).toHaveLength(0);

    // 3. Transition run to QUARANTINED_NONDETERMINISM and verify late failTask on actB does NOT enqueue a WORKFLOW_TURN
    await adminPool.query(
      "UPDATE chronograph.workflow_runs SET status = 'QUARANTINED_NONDETERMINISM' WHERE id = $1",
      [runId],
    );
    const failLate = await withTenantTx(apiPool, tenantA, (c) =>
      failTask(c, actB.id, {
        fenceToken: actB.fenceToken,
        workerBuildId: "v1",
        error: { name: "Error", message: "late failure", code: "ERR", retryable: false },
        retryable: false,
      }),
    );
    expect(failLate.ok).toBe(true);
    expect(failLate.wakeups).toHaveLength(0);
    const turnsAfterLateFail = await adminPool.query(
      "SELECT id FROM chronograph.task_queue WHERE run_id = $1 AND task_type = 'WORKFLOW_TURN'",
      [runId],
    );
    expect(turnsAfterLateFail.rows).toHaveLength(0);

    // 4. Shadow fork per-activity invocation index: A (seq 3 -> idx 0), B (seq 4 -> idx 0), second A (seq 5 -> idx 1)
    const forkStart = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'w-shadow-idx', 'wf-sidx', 'q-sidx', 'idem-sidx', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(input)],
    );
    const parentId = forkStart.rows[0]!.run_id;
    const forkRes = await withTenantTx(apiPool, tenantA, (c) =>
      createShadowFork(c, {
        parentRunId: parentId,
        forkedFromSeq: 1,
        actorId: "tester",
        activityMocks: {},
      }),
    );
    const [shadowTurn] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-sidx",
        queueMode: "shadow",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-shadow",
      }),
    );
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, shadowTurn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: shadowTurn!.fenceToken,
        expectedLastSeq: shadowTurn!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/all:0/branch:p1/act:0:step-a",
            activityName: "step-a",
            input,
            maxAttempts: 1,
            timeoutMs: 5_000,
          },
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/all:0/branch:p2/act:1:step-b",
            activityName: "step-b",
            input,
            maxAttempts: 1,
            timeoutMs: 5_000,
          },
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/all:0/branch:p3/act:0:step-a",
            activityName: "step-a",
            input,
            maxAttempts: 1,
            timeoutMs: 5_000,
          },
        ],
      }),
    );
    const shadowActs = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-sidx",
        queueMode: "shadow",
        taskType: "ACTIVITY",
        limit: 5,
        leaseDurationMs: 10_000,
        workerId: "w-shadow",
      }),
    );
    expect(shadowActs.filter((a) => a.runId === forkRes.runId)).toHaveLength(3);
    const stepAs = shadowActs
      .filter((a) => a.activityName === "step-a")
      .sort((a, b) => (a.scheduledSeq ?? 0) - (b.scheduledSeq ?? 0));
    const stepB = shadowActs.find((a) => a.activityName === "step-b")!;
    expect(stepAs[0]!.activityInvocationIndex).toBe(0);
    expect(stepAs[1]!.activityInvocationIndex).toBe(1);
    expect(stepB.activityInvocationIndex).toBe(0);
  });

  it("enforces chronograph_migrator ownership, retires late activity completions cleanly, cancels open timers on terminal completion, enforces true fork depth 16, and sweeps pending signals safely", async () => {
    // 1. Verify tables are owned by chronograph_migrator and SECURITY DEFINER functions by chronograph_system
    const tableOwners = await adminPool.query<{ tablename: string; tableowner: string }>(
      "SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'chronograph'",
    );
    expect(tableOwners.rows.length).toBeGreaterThanOrEqual(10);
    for (const row of tableOwners.rows) {
      expect(row.tableowner).toBe("chronograph_migrator");
    }
    const fnOwners = await adminPool.query<{ proname: string; owner: string }>(
      `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'chronograph' AND p.prosecdef = true`,
    );
    expect(fnOwners.rows.length).toBeGreaterThanOrEqual(5);
    for (const row of fnOwners.rows) {
      expect(row.owner).toBe("chronograph_system");
    }

    // 2. Terminal COMPLETE cancels open timers & pending approvals; sweepDueTimersBatch never fires on terminal runs;
    //    and completeActivityTask on a terminal run deletes the ACTIVITY task row and returns RUN_NOT_RUNNABLE.
    const input = defaultPayloadCodec.encode({ n: 1 });
    const started = await adminPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'w-term', 'wf-term-clean', 'q-term', 'idem-term-1', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(input)],
    );
    const runId = started.rows[0]!.run_id;

    const [turn1] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-term",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-t1",
      }),
    );

    const pastIso = new Date(Date.now() - 1_000).toISOString();
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, turn1!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn1!.fenceToken,
        expectedLastSeq: turn1!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/act:0:slow",
            activityName: "slow",
            input,
            maxAttempts: 2,
          },
          {
            type: "START_TIMER",
            commandId: "root/sleep:0:t1",
            timerKey: "t1",
            kind: "SLEEP",
            fireAt: pastIso,
          },
          {
            type: "REQUEST_APPROVAL",
            commandId: "root/appr:0:a1",
            approvalKey: "a1",
            requiredRole: "finance_approver",
            requirePasskey: false,
            payload: { amount: 100 },
            expiresAt: pastIso,
          },
        ],
      }),
    );

    // Claim the activity (so it is LEASED while the run completes via another branch)
    const [leasedAct] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-term",
        queueMode: "live",
        taskType: "ACTIVITY",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-act-slow",
      }),
    );
    expect(leasedAct!.timeoutMs).toBeUndefined();

    // Enqueue a turn and COMPLETE the run while timer, approval, and leasedAct are open
    await adminPool.query(
      `INSERT INTO chronograph.task_queue (tenant_id, namespace, queue_name, queue_mode, task_type, run_id, payload_json, status)
       VALUES ($1, 'default', 'q-term', 'live', 'WORKFLOW_TURN', $2, '{}'::jsonb, 'PENDING')`,
      [tenantA, runId],
    );
    const [turn2] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-term",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-t2",
      }),
    );
    const compTurn = await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, turn2!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn2!.fenceToken,
        expectedLastSeq: turn2!.lastSeq,
        workerBuildId: "v1",
        outcome: "COMPLETE",
        output: defaultPayloadCodec.encode({ done: true }),
        hasRaceResolution: false,
        commands: [],
      }),
    );
    expect(compTurn.ok).toBe(true);

    // Open timers must already be canceled and open approvals expired
    const openTimers = await adminPool.query(
      "SELECT id FROM chronograph.timers WHERE run_id = $1 AND fired_at IS NULL AND canceled_at IS NULL",
      [runId],
    );
    expect(openTimers.rows).toHaveLength(0);
    const openApprovals = await adminPool.query(
      "SELECT id FROM chronograph.approval_requests WHERE run_id = $1 AND status = 'PENDING'",
      [runId],
    );
    expect(openApprovals.rows).toHaveLength(0);

    // Even if a stray unfired timer existed on a COMPLETED run, sweepDueTimersBatch cancels it without appending events
    await adminPool.query(
      `INSERT INTO chronograph.timers (tenant_id, run_id, scheduled_seq, command_id, kind, fire_at)
       VALUES ($1, $2, 999, 'root/sleep:99:stray', 'SLEEP', now() - interval '1 second')`,
      [tenantA, runId],
    );
    const seqBeforeSweep = (
      await adminPool.query<{ last_seq: number }>("SELECT last_seq FROM chronograph.workflow_runs WHERE id = $1", [runId])
    ).rows[0]!.last_seq;
    await sweepDueTimersBatch(systemPool, 50);
    const seqAfterSweep = (
      await adminPool.query<{ last_seq: number }>("SELECT last_seq FROM chronograph.workflow_runs WHERE id = $1", [runId])
    ).rows[0]!.last_seq;
    expect(seqAfterSweep).toBe(seqBeforeSweep);

    // Late completeActivityTask on COMPLETED run must delete the ACTIVITY row and return RUN_NOT_RUNNABLE
    const lateComplete = await withTenantTx(apiPool, tenantA, (c) =>
      completeActivityTask(c, leasedAct!.id, {
        taskType: "ACTIVITY",
        fenceToken: leasedAct!.fenceToken,
        workerBuildId: "v1",
        output: defaultPayloadCodec.encode({ late: true }),
      }),
    );
    expect(lateComplete.ok).toBe(false);
    expect(lateComplete.conflict).toBe("RUN_NOT_RUNNABLE");
    const remainingAct = await adminPool.query(
      "SELECT id FROM chronograph.task_queue WHERE id = $1",
      [leasedAct!.id],
    );
    expect(remainingAct.rows).toHaveLength(0);

    // 3. True fork depth limit of 16: 16 chained forks succeed, 17th fails with ForkValidationError
    let curParent = runId;
    for (let d = 1; d <= 16; d++) {
      const f = await withTenantTx(apiPool, tenantA, (c) =>
        createShadowFork(c, {
          parentRunId: curParent,
          forkedFromSeq: 1,
          actorId: "depth-tester",
          activityMocks: {},
        }),
      );
      curParent = f.runId;
    }
    await expect(
      withTenantTx(apiPool, tenantA, (c) =>
        createShadowFork(c, {
          parentRunId: curParent,
          forkedFromSeq: 1,
          actorId: "depth-tester",
          activityMocks: {},
        }),
      ),
    ).rejects.toThrow(/Maximum fork depth \(16\) exceeded/);
  });

  it("covers Kysely DB helper, scope guards, turn command variants, fork validation branches, and empty sweeps", async () => {
    // Kysely typed DB helper query
    const kysely = createKyselyDb(adminPool);
    const tenantRows = await kysely
      .selectFrom("chronograph.tenants")
      .select(["id", "slug"])
      .where("id", "=", tenantA)
      .execute();
    expect(tenantRows[0]?.slug).toBe("tenant-a");

    // Re-running runMigrations is an idempotent no-op
    expect(await runMigrations(adminPool)).toEqual([]);

    // OIDC lookup (miss + hit)
    expect(await lookupOidcUser(apiPool, "nonexistent-sub")).toBeNull();
    await adminPool.query(
      "INSERT INTO chronograph.users (tenant_id, oidc_sub, email) VALUES ($1, 'oidc-sub-cov', 'cov@demo.local') ON CONFLICT DO NOTHING",
      [tenantA],
    );
    const foundUser = await lookupOidcUser(apiPool, "oidc-sub-cov");
    expect(foundUser?.email).toBe("cov@demo.local");

    // Start run via centralized wrapper + exercise listWorkflowRuns filters, scope checks, heartbeat/release
    const input = defaultPayloadCodec.encode({ k: 1 });
    const s1 = await startWorkflowRun(apiPool, {
      tenantId: tenantA,
      namespace: "ns-cov",
      workflowName: "wf-cov",
      workflowId: "wf-cov-1",
      queueName: "q-cov",
      idempotencyKey: "idem-cov-1",
      input,
    });
    const runId = s1.runId!;

    const listed = await withTenantTx(apiPool, tenantA, (c) =>
      listWorkflowRuns(c, { namespace: "ns-cov", status: "RUNNING", workflowName: "wf-cov", limit: 10 }),
    );
    expect(listed.some((r) => r.id === runId)).toBe(true);

    const missingScope = await withTenantTx(apiPool, tenantA, (c) =>
      assertRunInWorkerScope(c, "00000000-0000-4000-8000-000000000099", {
        namespace: "ns-cov",
        allowedQueues: ["q-cov"],
        queueMode: "live",
      }),
    );
    expect(missingScope).toEqual({ ok: false, reason: "NOT_FOUND" });

    const forbiddenScope = await withTenantTx(apiPool, tenantA, (c) =>
      assertRunInWorkerScope(c, runId, {
        namespace: "ns-cov",
        allowedQueues: ["other-q"],
        queueMode: "live",
      }),
    );
    expect(forbiddenScope).toEqual({ ok: false, reason: "FORBIDDEN" });

    const okScope = await withTenantTx(apiPool, tenantA, (c) =>
      assertRunInWorkerScope(c, runId, {
        namespace: "ns-cov",
        allowedQueues: ["q-cov"],
        queueMode: "live",
      }),
    );
    expect(okScope.ok).toBe(true);

    const [t1] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "ns-cov",
        queueName: "q-cov",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-cov",
      }),
    );
    expect(t1).toBeDefined();

    // countActiveLeasesByWorker, heartbeatTask (ok + stale), releaseTask (stale + ok)
    const leases = await withTenantTx(apiPool, tenantA, (c) => countActiveLeasesByWorker(c));
    expect(leases.get("w-cov")).toBeGreaterThanOrEqual(1);

    const hbBad = await withTenantTx(apiPool, tenantA, (c) =>
      heartbeatTask(c, { taskId: t1!.id, fenceToken: "999", leaseDurationMs: 10_000 }),
    );
    expect(hbBad.ok).toBe(false);
    const hbOk = await withTenantTx(apiPool, tenantA, (c) =>
      heartbeatTask(c, {
        taskId: t1!.id,
        fenceToken: t1!.fenceToken,
        leaseDurationMs: 10_000,
        scope: { namespace: "ns-cov", allowedQueues: ["q-cov"], queueMode: "live" },
      }),
    );
    expect(hbOk.ok).toBe(true);

    const relBad = await withTenantTx(apiPool, tenantA, (c) =>
      releaseTask(c, { taskId: t1!.id, fenceToken: "999" }),
    );
    expect(relBad.released).toBe(false);
    const relOk = await withTenantTx(apiPool, tenantA, (c) =>
      releaseTask(c, {
        taskId: t1!.id,
        fenceToken: t1!.fenceToken,
        scope: { namespace: "ns-cov", allowedQueues: ["q-cov"], queueMode: "live" },
      }),
    );
    expect(relOk.released).toBe(true);

    // Re-claim and exercise scope FORBIDDEN + command variants (CLOCK, PATCH, RACE, TIMER + CANCEL, ACTIVITY + CANCEL) + CONTINUE_AS_NEW
    const [t2] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "ns-cov",
        queueName: "q-cov",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-cov",
      }),
    );
    const forbTurn = await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(
        c,
        t2!.id,
        {
          taskType: "WORKFLOW_TURN",
          fenceToken: t2!.fenceToken,
          expectedLastSeq: t2!.lastSeq,
          workerBuildId: "v1",
          outcome: "SUSPEND",
          hasRaceResolution: false,
          commands: [],
        },
        { namespace: "ns-cov", allowedQueues: ["wrong"], queueMode: "live" },
      ),
    );
    expect(forbTurn.conflict).toBe("FORBIDDEN");

    // STALE_HISTORY fast path
    const staleTurn = await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, t2!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: t2!.fenceToken,
        expectedLastSeq: 999,
        workerBuildId: "v1",
        outcome: "COMPLETE",
        output: input,
        hasRaceResolution: false,
        commands: [],
      }),
    );
    expect(staleTurn.conflict).toBe("STALE_HISTORY");

    // Claim coalesced turn and commit rich commands + SUSPEND
    const [t3] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "ns-cov",
        queueName: "q-cov",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-cov",
      }),
    );
    const suspendRes = await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, t3!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: t3!.fenceToken,
        expectedLastSeq: t3!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          { type: "RECORD_CLOCK", commandId: "root/now:0", isoTimestamp: new Date().toISOString(), epochMs: Date.now() },
          { type: "RECORD_PATCH", commandId: "root/patch:p1", patchId: "p1", branchPath: "root" },
          { type: "RESOLVE_RACE", commandId: "root/race:0", raceId: "root/race:0", winnerBranchKey: "a" },
          { type: "START_TIMER", commandId: "root/sleep:0:s1", timerKey: "s1", kind: "SLEEP", fireAt: new Date(Date.now() + 60_000).toISOString() },
          { type: "CANCEL_TIMER", commandId: "root/sleep:0:s1", scheduledSeq: 6, timerKey: "s1", reason: "done" },
          { type: "SCHEDULE_ACTIVITY", commandId: "root/act:0:a1", activityName: "a1", input, maxAttempts: 3 },
          { type: "CANCEL_ACTIVITY", commandId: "root/act:0:a1", scheduledSeq: 8, activityName: "a1", reason: "lost" },
        ],
      }),
    );
    expect(suspendRes.ok).toBe(true);

    // Fork validation errors (missing parent, out-of-bounds, non-boundary, overrideSeq invalid)
    await expect(
      withTenantTx(apiPool, tenantA, (c) =>
        createShadowFork(c, {
          parentRunId: "00000000-0000-4000-8000-000000000099",
          forkedFromSeq: 1,
          actorId: "u",
        }),
      ),
    ).rejects.toBeInstanceOf(ForkValidationError);
    await expect(
      withTenantTx(apiPool, tenantA, (c) =>
        createShadowFork(c, { parentRunId: runId, forkedFromSeq: 9999, actorId: "u" }),
      ),
    ).rejects.toBeInstanceOf(ForkValidationError);
    await expect(
      withTenantTx(apiPool, tenantA, (c) =>
        createShadowFork(c, { parentRunId: runId, forkedFromSeq: 2, actorId: "u" }),
      ),
    ).rejects.toBeInstanceOf(ForkValidationError);
    await expect(
      withTenantTx(apiPool, tenantA, (c) =>
        createShadowFork(c, {
          parentRunId: runId,
          forkedFromSeq: 1,
          overrideSeq: 1,
          stepOverride: input,
          actorId: "u",
        }),
      ),
    ).rejects.toBeInstanceOf(ForkValidationError);

    // Synthetic signal fork
    const synFork = await withTenantTx(apiPool, tenantA, (c) =>
      createShadowFork(c, {
        parentRunId: runId,
        forkedFromSeq: 1,
        syntheticSignals: [{ signalName: "go", payload: input }],
        actorId: "u",
      }),
    );
    expect(synFork.lastSeq).toBe(2);

    // CONTINUE_AS_NEW + FAIL + cancelWorkflowRun + unquarantineWorkflowRun error branches
    await adminPool.query(
      `INSERT INTO chronograph.task_queue (tenant_id, namespace, queue_name, queue_mode, task_type, run_id, payload_json, status)
       VALUES ($1, 'ns-cov', 'q-cov', 'live', 'WORKFLOW_TURN', $2, '{}'::jsonb, 'PENDING')`,
      [tenantA, runId],
    );
    const [t4] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "ns-cov",
        queueName: "q-cov",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-cov",
      }),
    );
    const canRes = await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, t4!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: t4!.fenceToken,
        expectedLastSeq: t4!.lastSeq,
        workerBuildId: "v1",
        outcome: "CONTINUE_AS_NEW",
        nextInput: input,
        hasRaceResolution: false,
        commands: [],
      }),
    );
    expect(canRes.ok).toBe(true);
    expect(canRes.nextRunId).toBeDefined();

    // FAIL the continued run, then verify cancelWorkflowRun on terminal/missing and unquarantine on non-quarantined
    const [tNext] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "ns-cov",
        queueName: "q-cov",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-cov",
      }),
    );
    const failTurnRes = await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, tNext!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: tNext!.fenceToken,
        expectedLastSeq: tNext!.lastSeq,
        workerBuildId: "v1",
        outcome: "FAIL",
        error: { name: "Error", message: "boom", code: "WORKFLOW_ERROR", retryable: false },
        hasRaceResolution: false,
        commands: [],
      }),
    );
    expect(failTurnRes.ok).toBe(true);

    const cancelMissing = await withTenantTx(apiPool, tenantA, (c) =>
      cancelWorkflowRun(c, { runId: "00000000-0000-4000-8000-000000000099", actorId: "u", reason: "r" }),
    );
    expect(cancelMissing).toEqual({ canceled: false, status: null });
    const cancelAlreadyTerminal = await withTenantTx(apiPool, tenantA, (c) =>
      cancelWorkflowRun(c, { runId: canRes.nextRunId!, actorId: "u", reason: "r" }),
    );
    expect(cancelAlreadyTerminal).toEqual({ canceled: false, status: "FAILED" });
    const unqNotQuarantined = await withTenantTx(apiPool, tenantA, (c) =>
      unquarantineWorkflowRun(c, { runId: canRes.nextRunId!, actorId: "u", reason: "r" }),
    );
    expect(unqNotQuarantined.unquarantined).toBe(false);

    // Approvals list filters + missing approval resolve + empty sweeper fast paths + withSystemTx rollback
    const apprList = await withTenantTx(apiPool, tenantA, (c) =>
      listApprovals(c, { status: "EXPIRED", includeShadow: true, limit: 5 }),
    );
    expect(Array.isArray(apprList)).toBe(true);
    const missingAppr = await withTenantTx(apiPool, tenantA, (c) =>
      resolveApprovalDecision(c, {
        approvalId: "00000000-0000-4000-8000-000000000099",
        actorId: "u",
        decision: "APPROVED",
      }),
    );
    expect(missingAppr.conflict).toBe("NOT_PENDING");

    await expect(
      withSystemTx(systemPool, async () => {
        throw new Error("expected rollback");
      }),
    ).rejects.toThrow("expected rollback");

    expect((await sweepDueTimersBatch(systemPool, 10)).firedCount).toBe(0);
    expect((await sweepExpiredLeasesBatch(systemPool, 10)).reclaimedCount).toBe(0);
    expect((await sweepUnconsumedSignalsBatch(systemPool, 10)).coalescedCount).toBe(0);

    // Auth lookup misses + runs defaults + retryable failTask / FORBIDDEN branches
    expect(await lookupTenantWebhook(apiPool, "no-such-tenant")).toBeNull();
    expect(await lookupWorkerClient(apiPool, "no-such-worker")).toBeNull();
    expect(
      await withTenantTx(apiPool, tenantA, (c) =>
        findActiveLiveRunByWorkflowId(c, { tenantId: tenantA, namespace: "default", workflowId: "missing-wf" }),
      ),
    ).toBeNull();

    const sDefault = await startWorkflowRun(apiPool, {
      tenantId: tenantA,
      workflowName: "wf-default-cov",
      workflowId: "wf-default-cov-1",
      input,
      traceContext: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
    });
    expect(sDefault.outcome).toBe("CREATED");
    const sigDefault = await signalWorkflowRun(apiPool, {
      tenantId: tenantA,
      workflowId: "wf-default-cov-1",
      signalName: "ping",
      idempotencyKey: "idem-sig-def-1",
      payload: input,
      traceContext: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
    });
    expect(sigDefault.duplicated).toBe(false);

    // Retryable failTask returns retryAfterMs & retryWakeup, and scope mismatch returns FORBIDDEN
    const [defTurn] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "default",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-def",
      }),
    );
    const forbFail = await withTenantTx(apiPool, tenantA, (c) =>
      failTask(
        c,
        defTurn!.id,
        {
          fenceToken: defTurn!.fenceToken,
          workerBuildId: "v1",
          retryable: true,
          error: { name: "Error", message: "tmp", code: "TASK_FAILED", retryable: true },
        },
        { namespace: "default", allowedQueues: ["other"], queueMode: "live" },
      ),
    );
    expect(forbFail.conflict).toBe("FORBIDDEN");

    const staleFail = await withTenantTx(apiPool, tenantA, (c) =>
      failTask(c, defTurn!.id, {
        fenceToken: "999",
        workerBuildId: "v1",
        retryable: true,
        error: { name: "Error", message: "tmp", code: "TASK_FAILED", retryable: true },
      }),
    );
    expect(staleFail.conflict).toBe("FENCE_MISMATCH");

    const retryFail = await withTenantTx(apiPool, tenantA, (c) =>
      failTask(c, defTurn!.id, {
        fenceToken: defTurn!.fenceToken,
        workerBuildId: "v1",
        retryable: true,
        error: { name: "Error", message: "transient", code: "TASK_FAILED", retryable: true },
      }),
    );
    expect(retryFail.ok).toBe(true);
    expect(retryFail.deadLettered).toBe(false);
    expect(retryFail.retryAfterMs).toBeGreaterThanOrEqual(100);
    expect(retryFail.retryWakeup?.runId).toBe(sDefault.runId);
  });

  it("enforces NOLOGIN migrator, idx_task_queue_run_id, releaseTask cancel cleanup, anti-starvation, and quarantine recovery", async () => {
    // 1. chronograph_migrator must be NOLOGIN; idx_task_queue_run_id must exist; db_role_tenants must exist
    const roleRes = await adminPool.query<{ rolcanlogin: boolean }>(
      "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'chronograph_migrator'",
    );
    expect(roleRes.rows[0]?.rolcanlogin).toBe(false);

    const idxRes = await adminPool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'chronograph' AND indexname = 'idx_task_queue_run_id'",
    );
    expect(idxRes.rows).toHaveLength(1);

    const rlsRes = await adminPool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'chronograph' AND c.relname = 'worker_clients'`,
    );
    expect(rlsRes.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    await expect(
      apiPool.query("SELECT id FROM chronograph.tenants"),
    ).rejects.toThrow(/permission denied/i);

    // 2. Anti-starvation: 35 orphaned PENDING tasks on a quarantined run must NOT block claiming a healthy run
    const input = defaultPayloadCodec.encode({ antiStarve: true });
    const qStart = await startWorkflowRun(apiPool, {
      tenantId: tenantA,
      workflowName: "wf-starve-quarantined",
      workflowId: "wf-starve-q",
      queueName: "q-starve",
      input,
    });
    const [qTurn] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-starve",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-starve",
      }),
    );
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, qTurn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: qTurn!.fenceToken,
        expectedLastSeq: qTurn!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: Array.from({ length: 35 }, (_, idx) => ({
          type: "SCHEDULE_ACTIVITY" as const,
          commandId: `root/act:${idx}:fan`,
          activityName: "fan",
          input,
          maxAttempts: 2,
        })),
      }),
    );
    await adminPool.query(
      "UPDATE chronograph.workflow_runs SET status = 'QUARANTINED_NONDETERMINISM' WHERE id = $1",
      [qStart.runId],
    );

    const healthyStart = await startWorkflowRun(apiPool, {
      tenantId: tenantA,
      workflowName: "wf-starve-healthy",
      workflowId: "wf-starve-ok",
      queueName: "q-starve",
      input,
    });
    const [hTurn] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-starve",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-starve",
      }),
    );
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, hTurn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: hTurn!.fenceToken,
        expectedLastSeq: hTurn!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/act:0:healthy",
            activityName: "healthy",
            input,
            maxAttempts: 2,
          },
        ],
      }),
    );

    const claimedHealthy = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-starve",
        queueMode: "live",
        taskType: "ACTIVITY",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-starve",
      }),
    );
    expect(claimedHealthy).toHaveLength(1);
    expect(claimedHealthy[0]!.runId).toBe(healthyStart.runId);

    // 3. releaseTask on a cancel_requested=true task deletes it instead of creating a zombie PENDING row
    await adminPool.query("UPDATE chronograph.task_queue SET cancel_requested = true WHERE id = $1", [
      claimedHealthy[0]!.id,
    ]);
    const relRes = await withTenantTx(apiPool, tenantA, (c) =>
      releaseTask(c, { taskId: claimedHealthy[0]!.id, fenceToken: claimedHealthy[0]!.fenceToken }),
    );
    expect(relRes.released).toBe(true);
    expect(relRes.wakeup).toBeUndefined();
    const zombieCheck = await adminPool.query("SELECT id FROM chronograph.task_queue WHERE id = $1", [
      claimedHealthy[0]!.id,
    ]);
    expect(zombieCheck.rows).toHaveLength(0);

    // 4. Multi-task same-run lease expiry: WORKFLOW_TURN at max_attempts + exhausted ACTIVITY in same batch.
    // The turn is reclaimed (crashed holders never fail a run); the activity is dead-lettered.
    const multiStart = await startWorkflowRun(apiPool, {
      tenantId: tenantA,
      workflowName: "wf-multi-expire",
      workflowId: "wf-multi-exp",
      queueName: "q-multi-exp",
      input,
    });
    const [mTurn1] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-multi-exp",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-multi",
      }),
    );
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, mTurn1!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: mTurn1!.fenceToken,
        expectedLastSeq: mTurn1!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/act:0:m",
            activityName: "m",
            input,
            maxAttempts: 2,
          },
        ],
      }),
    );
    const [mAct] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-multi-exp",
        queueMode: "live",
        taskType: "ACTIVITY",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-multi",
      }),
    );
    await adminPool.query(
      `INSERT INTO chronograph.task_queue (
         tenant_id, namespace, queue_name, queue_mode, task_type,
         run_id, payload_json, status, lease_owner, leased_until, attempt, max_attempts
       ) VALUES ($1, 'default', 'q-multi-exp', 'live', 'WORKFLOW_TURN',
                 $2, '{}'::jsonb, 'LEASED', 'w-multi', now() - interval '10 seconds', 3, 3)`,
      [tenantA, multiStart.runId],
    );
    await adminPool.query(
      "UPDATE chronograph.task_queue SET leased_until = now() - interval '5 seconds', attempt = 2, max_attempts = 2 WHERE id = $1",
      [mAct!.id],
    );
    const multiSweep = await sweepExpiredLeasesBatch(systemPool, 100);
    expect(multiSweep.reclaimedCount).toBe(1);
    expect(multiSweep.deadLetteredCount).toBe(1);
    const multiEvents = await withTenantTx(apiPool, tenantA, (c) => listRunEvents(c, multiStart.runId, 0));
    expect(multiEvents.some((e) => e.eventType === "WORKFLOW_FAILED")).toBe(false);
    expect(multiEvents.filter((e) => e.eventType === "ACTIVITY_FAILED")).toHaveLength(1);
    const remainingMultiTasks = await adminPool.query<{ task_type: string; status: string }>(
      "SELECT task_type, status FROM chronograph.task_queue WHERE run_id = $1",
      [multiStart.runId],
    );
    expect(remainingMultiTasks.rows).toEqual([{ task_type: "WORKFLOW_TURN", status: "PENDING" }]);
    const multiRun = await adminPool.query<{ status: string; has_pending_events: boolean }>(
      "SELECT status, has_pending_events FROM chronograph.workflow_runs WHERE id = $1",
      [multiStart.runId],
    );
    // ACTIVITY_FAILED could not coalesce a new turn (one is already queued), so it is flagged instead.
    expect(multiRun.rows[0]).toEqual({ status: "SUSPENDED", has_pending_events: true });

    // 5. Quarantined run preserves in-flight activity completion and deferred timer until unquarantine
    const qrStart = await startWorkflowRun(apiPool, {
      tenantId: tenantA,
      workflowName: "wf-quarantine-recover",
      workflowId: "wf-qr-rec",
      queueName: "q-qr-rec",
      input,
    });
    const [qrTurn] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-qr-rec",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-qr",
      }),
    );
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, qrTurn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: qrTurn!.fenceToken,
        expectedLastSeq: qrTurn!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "SCHEDULE_ACTIVITY",
            commandId: "root/act:0:qr",
            activityName: "qr",
            input,
            maxAttempts: 2,
          },
          {
            type: "START_TIMER",
            commandId: "root/sleep:0:qr",
            timerKey: "qr",
            kind: "SLEEP",
            fireAt: new Date(Date.now() - 1_000).toISOString(),
          },
        ],
      }),
    );
    const [qrAct] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-qr-rec",
        queueMode: "live",
        taskType: "ACTIVITY",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-qr",
      }),
    );
    await adminPool.query(
      "UPDATE chronograph.workflow_runs SET status = 'QUARANTINED_NONDETERMINISM' WHERE id = $1",
      [qrStart.runId],
    );
    // Due timer is deferred (not canceled) while quarantined
    await sweepDueTimersBatch(systemPool, 100);
    const deferredTimer = await adminPool.query<{ fired_at: Date | null; canceled_at: Date | null }>(
      "SELECT fired_at, canceled_at FROM chronograph.timers WHERE run_id = $1",
      [qrStart.runId],
    );
    expect(deferredTimer.rows[0]).toEqual({ fired_at: null, canceled_at: null });

    // In-flight activity completion records ACTIVITY_COMPLETED without waking a turn
    const qrActDone = await withTenantTx(apiPool, tenantA, (c) =>
      completeActivityTask(c, qrAct!.id, {
        taskType: "ACTIVITY",
        fenceToken: qrAct!.fenceToken,
        workerBuildId: "v1",
        output: defaultPayloadCodec.encode({ recovered: true }),
      }),
    );
    expect(qrActDone.ok).toBe(true);
    expect(qrActDone.wakeups).toHaveLength(0);

    // Unquarantine resumes cleanly and timer now fires
    const unq = await withTenantTx(apiPool, tenantA, (c) =>
      unquarantineWorkflowRun(c, { runId: qrStart.runId, actorId: "ops", reason: "deployed fix" }),
    );
    expect(unq.unquarantined).toBe(true);
    const firedAfterUnq = await sweepDueTimersBatch(systemPool, 100);
    expect(firedAfterUnq.firedCount).toBeGreaterThanOrEqual(1);
    const qrEvents = await withTenantTx(apiPool, tenantA, (c) => listRunEvents(c, qrStart.runId, 0));
    expect(qrEvents.some((e) => e.eventType === "ACTIVITY_COMPLETED")).toBe(true);
    expect(qrEvents.some((e) => e.eventType === "TIMER_FIRED")).toBe(true);

    // 6. FIFO claim fairness: an older task with a lexicographically higher UUID must be claimed before
    //    a newer task with a lower UUID when limit=1.
    const fifoA = await startWorkflowRun(apiPool, {
      tenantId: tenantA,
      workflowName: "wf-fifo",
      workflowId: "wf-fifo-1",
      queueName: "q-fifo",
      input,
    });
    const fifoB = await startWorkflowRun(apiPool, {
      tenantId: tenantA,
      workflowName: "wf-fifo",
      workflowId: "wf-fifo-2",
      queueName: "q-fifo",
      input,
    });
    const higherUuidRunId = fifoA.runId! > fifoB.runId! ? fifoA.runId! : fifoB.runId!;
    const lowerUuidRunId = fifoA.runId! > fifoB.runId! ? fifoB.runId! : fifoA.runId!;
    await adminPool.query(
      "UPDATE chronograph.task_queue SET available_at = now() - interval '10 seconds' WHERE run_id = $1",
      [higherUuidRunId],
    );
    await adminPool.query(
      "UPDATE chronograph.task_queue SET available_at = now() - interval '1 second' WHERE run_id = $1",
      [lowerUuidRunId],
    );
    const [fifoClaimed] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-fifo",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-fifo",
      }),
    );
    expect(fifoClaimed?.runId).toBe(higherUuidRunId);

    // 7. db_role_tenants pinning: a role pinned to tenantA can invoke start_run_v1 / signal_run_v1
    //    for tenantA and is rejected (42501) for tenantB even if it sets app.allowed_tenant_id.
    const pinnedRole = "pinned_tenant_a_test_role";
    await adminPool.query(
      `DO $$
       BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${pinnedRole}') THEN
           CREATE ROLE ${pinnedRole} LOGIN PASSWORD 'pinned_test_pw';
         END IF;
       END $$`,
    );
    await adminPool.query(`GRANT USAGE ON SCHEMA chronograph TO ${pinnedRole}`);
    await adminPool.query(
      `GRANT EXECUTE ON FUNCTION chronograph.start_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) TO ${pinnedRole}`,
    );
    await adminPool.query(
      `GRANT EXECUTE ON FUNCTION chronograph.signal_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) TO ${pinnedRole}`,
    );
    await adminPool.query(
      `INSERT INTO chronograph.db_role_tenants (role_name, tenant_id)
       VALUES ($1, $2)
       ON CONFLICT (role_name) DO UPDATE SET tenant_id = EXCLUDED.tenant_id`,
      [pinnedRole, tenantA],
    );
    const pinnedUrl = new URL(container.getConnectionUri());
    pinnedUrl.username = pinnedRole;
    pinnedUrl.password = "pinned_test_pw";
    const pinnedPool = createPgPool(pinnedUrl.toString(), 2);
    try {
      const okStart = await startWorkflowRun(pinnedPool, {
        tenantId: tenantA,
        workflowName: "wf-pinned",
        workflowId: "wf-pinned-ok",
        queueName: "q-pinned",
        input,
      });
      expect(okStart.outcome).toBe("CREATED");

      const okSig = await signalWorkflowRun(pinnedPool, {
        tenantId: tenantA,
        workflowId: "wf-pinned-ok",
        signalName: "ping",
        idempotencyKey: "sig-pinned-ok",
        payload: input,
      });
      expect(okSig.duplicated).toBe(false);

      // Attempting cross-tenant start_run_v1 or signal_run_v1 (even after setting legacy GUC) fails with 42501
      const c = await pinnedPool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('app.allowed_tenant_id', $1, true)", [tenantB]);
        await expect(
          startWorkflowRun(c, {
            tenantId: tenantB,
            workflowName: "wf-pinned-bad",
            workflowId: "wf-pinned-bad",
            queueName: "q-pinned",
            input,
          }),
        ).rejects.toMatchObject({ code: "42501" });
        await c.query("ROLLBACK");

        await expect(
          signalWorkflowRun(c, {
            tenantId: tenantB,
            workflowId: "wf-pinned-bad",
            signalName: "ping",
            idempotencyKey: "sig-pinned-bad",
            payload: input,
          }),
        ).rejects.toMatchObject({ code: "42501" });
      } finally {
        c.release();
      }
    } finally {
      await pinnedPool.end();
      await adminPool.query("DELETE FROM chronograph.db_role_tenants WHERE role_name = $1", [pinnedRole]);
      await adminPool.query(`REVOKE ALL ON SCHEMA chronograph FROM ${pinnedRole}`);
      await adminPool.query(
        `REVOKE EXECUTE ON FUNCTION chronograph.start_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) FROM ${pinnedRole}`,
      );
      await adminPool.query(
        `REVOKE EXECUTE ON FUNCTION chronograph.signal_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) FROM ${pinnedRole}`,
      );
      await adminPool.query(`DROP ROLE IF EXISTS ${pinnedRole}`);
    }
  });
});
