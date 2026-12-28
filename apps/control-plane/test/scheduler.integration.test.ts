import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import {
  claimTaskBatch,
  completeWorkflowTurn,
  createPgPool,
  failTask,
  getWorkflowRun,
  listRunEvents,
  resolveApprovalDecision,
  runMigrations,
  withTenantTx,
} from "@hrbn/chronograph-db";
import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";
import { createChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import { LeaseReaper } from "../src/scheduler/lease-reaper.js";
import { SignalSweeper } from "../src/scheduler/signal-sweeper.js";
import { TimerSweeper } from "../src/scheduler/timer-sweeper.js";

function withRole(connUri: string, role: string, password: string): string {
  const url = new URL(connUri);
  url.username = role;
  url.password = password;
  return url.toString();
}

describe("Control Plane HA Scheduler (PostgreSQL 17)", () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: pg.Pool;
  let systemPool: pg.Pool;
  let apiPool: pg.Pool;
  let tenantId: string;
  let approverUserId: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const baseUri = container.getConnectionUri();
    adminPool = createPgPool(baseUri, 5);
    await runMigrations(adminPool);
    await adminPool.query("ALTER ROLE chronograph_api WITH LOGIN PASSWORD 'api_pass'");
    await adminPool.query("ALTER ROLE chronograph_system WITH LOGIN PASSWORD 'sys_pass'");
    systemPool = createPgPool(withRole(baseUri, "chronograph_system", "sys_pass"), 10);
    apiPool = createPgPool(withRole(baseUri, "chronograph_api", "api_pass"), 10);

    const t = await systemPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug) VALUES ('sched-tenant') RETURNING id",
    );
    tenantId = t.rows[0]!.id;
    const u = await systemPool.query<{ id: string }>(
      "INSERT INTO chronograph.users (tenant_id, oidc_sub, email) VALUES ($1, 'sub-approver-1', 'approver@sched.local') RETURNING id",
      [tenantId],
    );
    approverUserId = u.rows[0]!.id;
  });

  afterAll(async () => {
    await apiPool?.end();
    await systemPool?.end();
    await adminPool?.end();
    await container?.stop();
  });

  it("handles approval-vs-expiry race without deadlocks and emits exactly one terminal approval event", async () => {
    const start = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'payout', 'wf-appr-race', 'q-appr', 'idem-appr', $2::jsonb, NULL)",
      [tenantId, JSON.stringify(defaultPayloadCodec.encode({ amount: 5000 }))],
    );
    const runId = start.rows[0]!.run_id;

    const [turn] = await withTenantTx(apiPool, tenantId, (c) =>
      claimTaskBatch(c, {
        tenantId,
        namespace: "default",
        queueName: "q-appr",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-1",
      }),
    );

    const pastIso = new Date(Date.now() - 2_000).toISOString();
    await withTenantTx(apiPool, tenantId, (c) =>
      completeWorkflowTurn(c, turn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn!.fenceToken,
        expectedLastSeq: turn!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "REQUEST_APPROVAL",
            commandId: "root/appr:0:cfo-signoff",
            approvalKey: "cfo-signoff",
            requiredRole: "finance_approver",
            requirePasskey: false,
            payload: { amount: 5000 },
            expiresAt: pastIso,
          },
        ],
      }),
    );

    const apprRow = await systemPool.query<{ id: string }>(
      "SELECT id FROM chronograph.approval_requests WHERE run_id = $1",
      [runId],
    );
    const approvalId = apprRow.rows[0]!.id;

    const metrics = createChronographMetrics();
    const timerSweeper = new TimerSweeper({ pool: systemPool, metrics });

    // Race concurrent approval decision against timer expiry sweeper
    const [approveRes, sweepRes] = await Promise.all([
      withTenantTx(apiPool, tenantId, (c) =>
        resolveApprovalDecision(c, {
          approvalId,
          decision: "APPROVED",
          actorId: approverUserId,
          reason: "Looks good",
          receipt: null,
        }),
      ),
      timerSweeper.runOnce(),
    ]);

    expect(sweepRes.candidateCount).toBeGreaterThanOrEqual(0);
    // If SKIP LOCKED deferred the row while resolveApprovalDecision held the run lock, next tick fires it cleanly
    if (!approveRes.ok && sweepRes.firedCount === 0) {
      await timerSweeper.runOnce();
    }
    const events = await withTenantTx(apiPool, tenantId, (c) => listRunEvents(c, runId));
    const terminalApprovalEvents = events.filter(
      (e) => e.eventType === "APPROVAL_RESOLVED" || e.eventType === "APPROVAL_EXPIRED",
    );
    expect(terminalApprovalEvents).toHaveLength(1);
    if (approveRes.ok) {
      expect(terminalApprovalEvents[0]!.eventType).toBe("APPROVAL_RESOLVED");
    } else {
      expect(terminalApprovalEvents[0]!.eventType).toBe("APPROVAL_EXPIRED");
    }
  });

  it("fires SIGNAL_TIMEOUT timers and appends SIGNAL_TIMED_OUT", async () => {
    const start = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'payout', 'wf-sig-timeout', 'q-sig', 'idem-sig-to', $2::jsonb, NULL)",
      [tenantId, JSON.stringify(defaultPayloadCodec.encode({}))],
    );
    const runId = start.rows[0]!.run_id;

    const [turn] = await withTenantTx(apiPool, tenantId, (c) =>
      claimTaskBatch(c, {
        tenantId,
        namespace: "default",
        queueName: "q-sig",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-1",
      }),
    );

    await withTenantTx(apiPool, tenantId, (c) =>
      completeWorkflowTurn(c, turn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn!.fenceToken,
        expectedLastSeq: turn!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "START_TIMER",
            commandId: "root/sig:0:payment-settled/timeout",
            timerKey: "payment-settled",
            kind: "SIGNAL_TIMEOUT",
            fireAt: new Date(Date.now() - 1_000).toISOString(),
          },
        ],
      }),
    );

    const sweeper = new TimerSweeper({ pool: systemPool, metrics: createChronographMetrics() });
    const res = await sweeper.runOnce();
    expect(res.firedCount).toBeGreaterThanOrEqual(1);

    const events = await withTenantTx(apiPool, tenantId, (c) => listRunEvents(c, runId));
    expect(events.some((e) => e.eventType === "SIGNAL_TIMED_OUT")).toBe(true);
  });

  it("reclaims expired activity leases, and moves exhausted activities to DLQ + ACTIVITY_FAILED", async () => {
    const metrics = createChronographMetrics();
    const reaper = new LeaseReaper({ pool: systemPool, metrics });

    // 1. Activity lease expiration + DLQ after maxAttempts=1
    const start1 = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'payout', 'wf-dlq-act', 'q-dlq', 'idem-dlq-act', $2::jsonb, NULL)",
      [tenantId, JSON.stringify(defaultPayloadCodec.encode({}))],
    );
    const run1Id = start1.rows[0]!.run_id;

    const [turn1] = await withTenantTx(apiPool, tenantId, (c) =>
      claimTaskBatch(c, {
        tenantId,
        namespace: "default",
        queueName: "q-dlq",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-1",
      }),
    );

    await withTenantTx(apiPool, tenantId, (c) =>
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
            commandId: "root/act:0:flaky",
            activityName: "flaky",
            input: defaultPayloadCodec.encode({}),
            maxAttempts: 2,
            timeoutMs: 5_000,
          },
        ],
      }),
    );

    // Claim attempt 1 and expire its lease -> should reclaim (PENDING)
    const [act1] = await withTenantTx(apiPool, tenantId, (c) =>
      claimTaskBatch(c, {
        tenantId,
        namespace: "default",
        queueName: "q-dlq",
        queueMode: "live",
        taskType: "ACTIVITY",
        limit: 1,
        leaseDurationMs: 5_000,
        workerId: "crashed-w1",
      }),
    );
    await systemPool.query(
      "UPDATE chronograph.task_queue SET leased_until = now() - interval '5 seconds' WHERE id = $1",
      [act1!.id],
    );
    const sweep1 = await reaper.runOnce();
    expect(sweep1.reclaimedCount).toBe(1);
    expect(sweep1.deadLetteredCount).toBe(0);

    // Make immediately available and claim attempt 2, then expire -> exhausted -> DLQ + ACTIVITY_FAILED
    await systemPool.query(
      "UPDATE chronograph.task_queue SET available_at = now() - interval '1 second' WHERE id = $1",
      [act1!.id],
    );
    const [act2] = await withTenantTx(apiPool, tenantId, (c) =>
      claimTaskBatch(c, {
        tenantId,
        namespace: "default",
        queueName: "q-dlq",
        queueMode: "live",
        taskType: "ACTIVITY",
        limit: 1,
        leaseDurationMs: 5_000,
        workerId: "crashed-w2",
      }),
    );
    expect(act2!.attempt).toBe(2);
    await systemPool.query(
      "UPDATE chronograph.task_queue SET leased_until = now() - interval '5 seconds' WHERE id = $1",
      [act2!.id],
    );
    const sweep2 = await reaper.runOnce();
    expect(sweep2.deadLetteredCount).toBe(1);

    const dlqRows = await systemPool.query(
      "SELECT failure_reason FROM chronograph.dead_letter_tasks WHERE run_id = $1",
      [run1Id],
    );
    expect(dlqRows.rows).toHaveLength(1);
    const run1Events = await withTenantTx(apiPool, tenantId, (c) => listRunEvents(c, run1Id));
    expect(run1Events.some((e) => e.eventType === "ACTIVITY_FAILED")).toBe(true);
  });

  it("keeps reclaiming a WORKFLOW_TURN whose holders keep crashing, past the old limit of 3, without failing the run", async () => {
    const metrics = createChronographMetrics();
    const reaper = new LeaseReaper({ pool: systemPool, metrics });

    const start = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'payout', 'wf-turn-crashes', 'q-turn-crash', 'idem-turn-crash', $2::jsonb, NULL)",
      [tenantId, JSON.stringify(defaultPayloadCodec.encode({}))],
    );
    const runId = start.rows[0]!.run_id;
    const claimTurn = (workerId: string) =>
      withTenantTx(apiPool, tenantId, (c) =>
        claimTaskBatch(c, {
          tenantId,
          namespace: "default",
          queueName: "q-turn-crash",
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
          limit: 1,
          leaseDurationMs: 5_000,
          workerId,
        }),
      );

    // Each holder is SIGKILLed: its lease just expires. Go past the old default max_attempts (3).
    const crashCount = 5;
    for (let crash = 1; crash <= crashCount; crash++) {
      const [turn] = await claimTurn(`crashed-turn-worker-${crash}`);
      expect(turn?.attempt).toBe(crash);
      expect(turn?.maxAttempts).toBe(10);
      await systemPool.query(
        "UPDATE chronograph.task_queue SET leased_until = now() - interval '5 seconds' WHERE id = $1",
        [turn!.id],
      );
      const sweep = await reaper.runOnce();
      expect(sweep).toEqual({ reclaimedCount: 1, deadLetteredCount: 0 });
      await systemPool.query(
        "UPDATE chronograph.task_queue SET available_at = now() - interval '1 second' WHERE id = $1",
        [turn!.id],
      );
    }

    const runAfterCrashes = await withTenantTx(apiPool, tenantId, (c) => getWorkflowRun(c, runId));
    expect(runAfterCrashes?.status).toBe("RUNNING");
    const dlq = await systemPool.query("SELECT 1 FROM chronograph.dead_letter_tasks WHERE run_id = $1", [runId]);
    expect(dlq.rows).toHaveLength(0);

    // A live worker then claims the same turn and finishes the run.
    const [survivorTurn] = await claimTurn("surviving-worker");
    expect(survivorTurn?.attempt).toBe(crashCount + 1);
    const commit = await withTenantTx(apiPool, tenantId, (c) =>
      completeWorkflowTurn(c, survivorTurn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: survivorTurn!.fenceToken,
        expectedLastSeq: survivorTurn!.lastSeq,
        workerBuildId: "v1",
        outcome: "COMPLETE",
        hasRaceResolution: false,
        commands: [],
        output: defaultPayloadCodec.encode({ ok: true }),
      }),
    );
    expect(commit.ok).toBe(true);
    const finishedRun = await withTenantTx(apiPool, tenantId, (c) => getWorkflowRun(c, runId));
    expect(finishedRun?.status).toBe("COMPLETED");
    const events = await withTenantTx(apiPool, tenantId, (c) => listRunEvents(c, runId));
    expect(events.some((e) => e.eventType === "WORKFLOW_FAILED")).toBe(false);
  });

  it("fails the run once a WORKFLOW_TURN has used up its max_attempts through expired leases", async () => {
    const metrics = createChronographMetrics();
    const reaper = new LeaseReaper({ pool: systemPool, metrics });

    const start = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'payout', 'wf-turn-never-commits', 'q-turn-limit', 'idem-turn-limit', $2::jsonb, NULL)",
      [tenantId, JSON.stringify(defaultPayloadCodec.encode({}))],
    );
    const runId = start.rows[0]!.run_id;
    // Stand in for max_attempts - 1 earlier expiries, so the next claim is the last one allowed.
    await systemPool.query(
      "UPDATE chronograph.task_queue SET attempt = max_attempts - 1 WHERE run_id = $1 AND task_type = 'WORKFLOW_TURN'",
      [runId],
    );
    const [turn] = await withTenantTx(apiPool, tenantId, (c) =>
      claimTaskBatch(c, {
        tenantId,
        namespace: "default",
        queueName: "q-turn-limit",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 5_000,
        workerId: "worker-that-never-commits",
      }),
    );
    expect(turn?.maxAttempts).toBe(10);
    expect(turn?.attempt).toBe(turn?.maxAttempts);
    await systemPool.query(
      "UPDATE chronograph.task_queue SET leased_until = now() - interval '5 seconds' WHERE id = $1",
      [turn!.id],
    );

    const sweep = await reaper.runOnce();
    expect(sweep).toEqual({ reclaimedCount: 0, deadLetteredCount: 1 });

    const failedRun = await withTenantTx(apiPool, tenantId, (c) => getWorkflowRun(c, runId));
    expect(failedRun?.status).toBe("FAILED");
    const dlq = await systemPool.query<{ failure_reason: string }>(
      "SELECT failure_reason FROM chronograph.dead_letter_tasks WHERE run_id = $1",
      [runId],
    );
    expect(dlq.rows).toEqual([{ failure_reason: "LEASE_EXPIRED_EXHAUSTED" }]);
    const events = await withTenantTx(apiPool, tenantId, (c) => listRunEvents(c, runId));
    expect(events.some((e) => e.eventType === "WORKFLOW_FAILED")).toBe(true);
  });

  it("retries a WORKFLOW_TURN reported as a retryable failure, then fails the run with the reported error", async () => {
    const start = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'payout', 'wf-turn-retryable', 'q-turn-retry', 'idem-turn-retry', $2::jsonb, NULL)",
      [tenantId, JSON.stringify(defaultPayloadCodec.encode({}))],
    );
    const runId = start.rows[0]!.run_id;
    // Stand in for max_attempts - 2 earlier attempts, so 2 claims are left.
    await systemPool.query(
      "UPDATE chronograph.task_queue SET attempt = max_attempts - 2 WHERE run_id = $1 AND task_type = 'WORKFLOW_TURN'",
      [runId],
    );
    const error = { name: "Error", message: "unknown encryption key id", code: "WORKFLOW_TURN_ERROR", retryable: true };
    const claimAndFail = async () => {
      const [turn] = await withTenantTx(apiPool, tenantId, (c) =>
        claimTaskBatch(c, {
          tenantId,
          namespace: "default",
          queueName: "q-turn-retry",
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
          limit: 1,
          leaseDurationMs: 5_000,
          workerId: "worker-with-wrong-key",
        }),
      );
      const res = await withTenantTx(apiPool, tenantId, (c) =>
        failTask(c, turn!.id, { fenceToken: turn!.fenceToken, workerBuildId: "v1", error, retryable: true }),
      );
      return { turn: turn!, res };
    };

    const first = await claimAndFail();
    expect(first.turn.attempt).toBe(first.turn.maxAttempts - 1);
    expect(first.res).toMatchObject({ ok: true, deadLettered: false });
    expect(first.res.retryAfterMs).toBeGreaterThan(0);
    await systemPool.query(
      "UPDATE chronograph.task_queue SET available_at = now() - interval '1 second' WHERE id = $1",
      [first.turn.id],
    );

    const last = await claimAndFail();
    expect(last.turn.attempt).toBe(last.turn.maxAttempts);
    expect(last.res).toMatchObject({ ok: true, deadLettered: true });

    const failedRun = await withTenantTx(apiPool, tenantId, (c) => getWorkflowRun(c, runId));
    expect(failedRun?.status).toBe("FAILED");
    const dlq = await systemPool.query<{ failure_reason: string; last_error: { message: string } }>(
      "SELECT failure_reason, last_error FROM chronograph.dead_letter_tasks WHERE run_id = $1",
      [runId],
    );
    expect(dlq.rows).toEqual([
      { failure_reason: "MAX_ATTEMPTS_EXHAUSTED", last_error: expect.objectContaining({ message: "unknown encryption key id" }) },
    ]);
  });

  it("coalesces a WORKFLOW_TURN for aged unconsumed pending_signals", async () => {
    const start = await apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'payout', 'wf-sig-sweep', 'q-sigsweep', 'idem-ss', $2::jsonb, NULL)",
      [tenantId, JSON.stringify(defaultPayloadCodec.encode({}))],
    );
    const runId = start.rows[0]!.run_id;
    // Remove initial turn to simulate a run that went idle before a signal arrived
    await systemPool.query("DELETE FROM chronograph.task_queue WHERE run_id = $1", [runId]);
    await systemPool.query(
      `INSERT INTO chronograph.pending_signals (
         tenant_id, namespace, workflow_id, signal_name, idempotency_key, payload_json, created_at
       ) VALUES ($1, 'default', 'wf-sig-sweep', 'bank-cleared', 'sig-old-1', $2::jsonb, now() - interval '2 seconds')`,
      [tenantId, JSON.stringify(defaultPayloadCodec.encode({ ok: true }))],
    );

    const sweeper = new SignalSweeper({ pool: systemPool, metrics: createChronographMetrics() });
    const res = await sweeper.runOnce();
    expect(res.coalescedCount).toBe(1);

    const queued = await systemPool.query(
      "SELECT id FROM chronograph.task_queue WHERE run_id = $1 AND task_type = 'WORKFLOW_TURN' AND status = 'PENDING'",
      [runId],
    );
    expect(queued.rows).toHaveLength(1);
  });
});
