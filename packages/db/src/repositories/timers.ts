import type pg from "pg";
import type { TaskType, TimerKind, TraceContext, WorkflowRunStatus } from "@hrbn/chronograph-protocol";
import { withSystemTx } from "../client.js";
import { appendWorkflowEvent } from "./events.js";
import {
  enqueueCoalescedWorkflowTurn,
  isRunnableStatus,
  isTerminalStatus,
  toQueueMode,
  toTurnRunRef,
  type WakeupHint,
} from "./run-lifecycle.js";
import {
  archiveDeadLetterTask,
  computeRetryBackoffMs,
  mapDeadLetterTaskInput,
  type DeadLetterTaskRowLike,
} from "./task-settlement.js";

export interface FiredTimerInfo {
  runId: string;
  kind: TimerKind;
  traceContext: TraceContext | null;
}

export interface ReclaimedLeaseInfo {
  taskId: string;
  runId: string;
  queueName: string;
  taskType: TaskType;
  previousOwner: string | null;
  traceContext: TraceContext | null;
}

export interface DeadLetteredLeaseInfo {
  taskId: string;
  runId: string;
  queueName: string;
  taskType: TaskType;
  traceContext: TraceContext | null;
}

/**
 * Two-phase lock-order-safe timer sweeper:
 *   Phase A: unlocked candidate scan for up to `batchSize` due timers.
 *   Phase B: lock distinct workflow_runs ORDER BY id ASC FOR UPDATE SKIP LOCKED (#1),
 *            then lock & re-verify approval_requests (#2) -> timers (#3) -> task_queue (#5) -> events (#6).
 */
export async function sweepDueTimersBatch(
  pool: pg.Pool,
  batchSize = 100,
): Promise<{
  firedCount: number;
  candidateCount: number;
  wakeups: WakeupHint[];
  firedTimers: FiredTimerInfo[];
  maxLagMs: number;
}> {
  const candRes = await pool.query<{ id: string; run_id: string }>(
    `SELECT t.id, t.run_id
     FROM chronograph.timers t
     JOIN chronograph.workflow_runs r
       ON r.id = t.run_id
     WHERE t.fired_at IS NULL
       AND t.canceled_at IS NULL
       AND t.fire_at <= now()
       AND r.status <> 'QUARANTINED_NONDETERMINISM'
     ORDER BY t.fire_at ASC, t.id ASC
     LIMIT $1`,
    [batchSize],
  );
  if (candRes.rows.length === 0) {
    return { firedCount: 0, candidateCount: 0, wakeups: [], firedTimers: [], maxLagMs: 0 };
  }

  const candidateTimerIds = candRes.rows.map((r) => r.id);
  const runIds = [...new Set(candRes.rows.map((r) => r.run_id))].sort();

  return withSystemTx(pool, async (client) => {
    const wakeups: WakeupHint[] = [];
    const firedTimers: FiredTimerInfo[] = [];
    let firedCount = 0;
    let maxLagMs = 0;

    // 1. Lock workflow_runs in ascending ID order with SKIP LOCKED
    const runsRes = await client.query<{
      id: string;
      tenant_id: string;
      namespace: string;
      queue_name: string;
      is_shadow: boolean;
      status: WorkflowRunStatus;
      last_seq: number;
    }>(
      `SELECT id, tenant_id, namespace, queue_name, is_shadow, status, last_seq
       FROM chronograph.workflow_runs
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED`,
      [runIds],
    );
    const lockedRunMap = new Map(runsRes.rows.map((r) => [r.id, r]));
    if (lockedRunMap.size === 0) {
      return { firedCount: 0, candidateCount: candRes.rows.length, wakeups: [], firedTimers: [], maxLagMs: 0 };
    }

    const lockedRunIds = [...lockedRunMap.keys()];

    // 2. Lock any PENDING approval_requests for these runs BEFORE timers
    await client.query(
      `SELECT id FROM chronograph.approval_requests
       WHERE run_id = ANY($1::uuid[]) AND status = 'PENDING'
       FOR UPDATE`,
      [lockedRunIds],
    );

    // 3. Re-lock and re-verify candidate timers for locked runs
    const timersRes = await client.query<{
      id: string;
      run_id: string;
      scheduled_seq: number;
      command_id: string;
      kind: TimerKind;
      fire_at: Date;
      trace_context: TraceContext | null;
    }>(
      `SELECT id, run_id, scheduled_seq, command_id, kind, fire_at, trace_context
       FROM chronograph.timers
       WHERE id = ANY($1::bigint[])
         AND run_id = ANY($2::uuid[])
         AND fired_at IS NULL
         AND canceled_at IS NULL
         AND fire_at <= now()
       ORDER BY run_id ASC, scheduled_seq ASC
       FOR UPDATE`,
      [candidateTimerIds, lockedRunIds],
    );

    const nowMs = Date.now();
    for (const timer of timersRes.rows) {
      const run = lockedRunMap.get(timer.run_id)!;

      // Cancel unfired timers on terminal runs; defer timers on QUARANTINED_NONDETERMINISM runs
      // so they still fire once the operator calls unquarantineWorkflowRun.
      if (isTerminalStatus(run.status)) {
        await client.query(
          "UPDATE chronograph.timers SET canceled_at = now() WHERE id = $1",
          [timer.id],
        );
        continue;
      }
      if (!isRunnableStatus(run.status)) {
        continue;
      }

      const lagMs = Math.max(0, nowMs - timer.fire_at.getTime());
      if (lagMs > maxLagMs) maxLagMs = lagMs;

      // 2/3. Mark approval expired (if APPROVAL_TIMEOUT) and timer fired BEFORE #5 task_queue and #6 events
      let expiredApprovalId: string | null = null;
      if (timer.kind === "APPROVAL_TIMEOUT") {
        const expRes = await client.query<{ id: string }>(
          `UPDATE chronograph.approval_requests
           SET status = 'EXPIRED', decided_at = now()
           WHERE run_id = $1 AND scheduled_seq = $2 AND status = 'PENDING'
           RETURNING id`,
          [run.id, timer.scheduled_seq],
        );
        expiredApprovalId = expRes.rows[0]?.id ?? null;
      }

      await client.query(
        "UPDATE chronograph.timers SET fired_at = now() WHERE id = $1",
        [timer.id],
      );

      const shouldEmitEvent = timer.kind !== "APPROVAL_TIMEOUT" || expiredApprovalId !== null;
      if (shouldEmitEvent) {
        // 5. Enqueue coalesced WORKFLOW_TURN BEFORE appending #6 workflow_events
        const { enqueued } = await enqueueCoalescedWorkflowTurn(
          client,
          toTurnRunRef(run, timer.trace_context),
        );
        if (enqueued) {
          wakeups.push({
            tenantId: run.tenant_id,
            queueName: run.queue_name,
            queueMode: toQueueMode(run.is_shadow),
            taskType: "WORKFLOW_TURN",
            runId: run.id,
          });
        }

        // 6. Append timer/expiry event and advance last_seq
        const nextSeq = run.last_seq + 1;
        if (timer.kind === "APPROVAL_TIMEOUT" && expiredApprovalId !== null) {
          await appendWorkflowEvent(client, {
            runId: run.id,
            seq: nextSeq,
            tenantId: run.tenant_id,
            eventType: "APPROVAL_EXPIRED",
            commandId: timer.command_id,
            scheduledSeq: timer.scheduled_seq,
            payload: { approvalId: expiredApprovalId, approvalKey: timer.command_id },
            traceContext: timer.trace_context,
          });
        } else if (timer.kind === "SIGNAL_TIMEOUT") {
          await appendWorkflowEvent(client, {
            runId: run.id,
            seq: nextSeq,
            tenantId: run.tenant_id,
            eventType: "SIGNAL_TIMED_OUT",
            commandId: timer.command_id,
            scheduledSeq: timer.scheduled_seq,
            payload: { signalName: timer.command_id, timeoutKey: timer.command_id },
            traceContext: timer.trace_context,
          });
        } else {
          await appendWorkflowEvent(client, {
            runId: run.id,
            seq: nextSeq,
            tenantId: run.tenant_id,
            eventType: "TIMER_FIRED",
            commandId: timer.command_id,
            scheduledSeq: timer.scheduled_seq,
            payload: {
              timerKey: timer.command_id,
              kind: timer.kind,
              firedAt: new Date(nowMs).toISOString(),
            },
            traceContext: timer.trace_context,
          });
        }

        run.last_seq = nextSeq;
        await client.query(
          "UPDATE chronograph.workflow_runs SET last_seq = $2 WHERE id = $1",
          [run.id, nextSeq],
        );
      }

      firedTimers.push({ runId: run.id, kind: timer.kind, traceContext: timer.trace_context });
      firedCount += 1;
    }

    return { firedCount, candidateCount: candRes.rows.length, wakeups, firedTimers, maxLagMs };
  });
}

export type ExpiredLeaseAction = "RETIRE" | "RECLAIM" | "DEAD_LETTER";

type ExpiredLeaseTask = {
  task_type: TaskType;
  cancel_requested: boolean;
  attempt: number;
  max_attempts: number;
  runStatus: WorkflowRunStatus;
};

/**
 * Decides what the reaper does with one expired lease.
 *
 * An expired lease means the holder crashed, stalled, or never received its claim response
 * (a SIGKILLed worker's open long-poll can still be handed tasks). It counts as a failed attempt.
 * The task is reclaimed until `attempt` reaches `max_attempts`, then dead-lettered. An ACTIVITY
 * takes `max_attempts` from its retry policy, and exhaustion is reported to the workflow as
 * ACTIVITY_FAILED. A WORKFLOW_TURN takes the column default, 10 (migration 009), which crashed
 * workers alone should never reach, and exhaustion fails the run. `attempt` drives the retry
 * backoff, so it grows for a task that keeps killing its workers.
 */
export function resolveExpiredLease(task: ExpiredLeaseTask): ExpiredLeaseAction {
  // Retire canceled tasks, tasks belonging to terminal runs, or stale WORKFLOW_TURN tasks on quarantined runs.
  // Preserve in-flight ACTIVITY tasks on QUARANTINED_NONDETERMINISM runs so unquarantine does not wedge.
  if (
    task.cancel_requested ||
    isTerminalStatus(task.runStatus) ||
    (!isRunnableStatus(task.runStatus) && task.task_type !== "ACTIVITY")
  ) {
    return "RETIRE";
  }
  if (task.attempt < task.max_attempts) {
    return "RECLAIM";
  }
  return "DEAD_LETTER";
}

/**
 * Two-phase lock-order-safe expired lease reaper:
 *   Phase A: unlocked candidate scan for expired LEASED tasks.
 *   Phase B: lock workflow_runs ORDER BY id ASC FOR UPDATE SKIP LOCKED (#1),
 *            then lock & re-verify task_queue (#5) -> events (#6).
 */
export async function sweepExpiredLeasesBatch(
  pool: pg.Pool,
  batchSize = 100,
): Promise<{
  reclaimedCount: number;
  deadLetteredCount: number;
  wakeups: WakeupHint[];
  reclaimedTasks: ReclaimedLeaseInfo[];
  deadLetteredTasks: DeadLetteredLeaseInfo[];
}> {
  // Prune any orphaned PENDING tasks on terminal runs (e.g. signal_run_v1 racing terminal commit)
  // so idx_task_queue_poll does not bloat. Uses deterministic ordering + SKIP LOCKED for HA schedulers.
  await pool.query(
    `DELETE FROM chronograph.task_queue
     WHERE status = 'PENDING'
       AND id IN (
         SELECT t.id
         FROM chronograph.task_queue t
         JOIN chronograph.workflow_runs r
           ON r.id = t.run_id
         WHERE t.status = 'PENDING'
           AND r.status IN ('COMPLETED', 'FAILED', 'CANCELED', 'CONTINUED_AS_NEW')
         ORDER BY t.id ASC
         LIMIT $1
         FOR UPDATE OF t SKIP LOCKED
       )`,
    [batchSize],
  );

  const candRes = await pool.query<{ id: string; run_id: string }>(
    `SELECT id, run_id
     FROM chronograph.task_queue
     WHERE status = 'LEASED'
       AND leased_until < now()
     ORDER BY leased_until ASC, id ASC
     LIMIT $1`,
    [batchSize],
  );
  if (candRes.rows.length === 0) {
    return {
      reclaimedCount: 0,
      deadLetteredCount: 0,
      wakeups: [],
      reclaimedTasks: [],
      deadLetteredTasks: [],
    };
  }

  const candidateTaskIds = candRes.rows.map((r) => r.id);
  const runIds = [...new Set(candRes.rows.map((r) => r.run_id))].sort();

  return withSystemTx(pool, async (client) => {
    const wakeups: WakeupHint[] = [];
    const reclaimedTasks: ReclaimedLeaseInfo[] = [];
    const deadLetteredTasks: DeadLetteredLeaseInfo[] = [];
    let reclaimedCount = 0;
    let deadLetteredCount = 0;

    // 1. Lock workflow_runs first
    const runsRes = await client.query<{
      id: string;
      tenant_id: string;
      namespace: string;
      queue_name: string;
      is_shadow: boolean;
      status: WorkflowRunStatus;
      last_seq: number;
    }>(
      `SELECT id, tenant_id, namespace, queue_name, is_shadow, status, last_seq
       FROM chronograph.workflow_runs
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED`,
      [runIds],
    );
    const lockedRunMap = new Map(runsRes.rows.map((r) => [r.id, r]));
    if (lockedRunMap.size === 0) {
      return {
        reclaimedCount: 0,
        deadLetteredCount: 0,
        wakeups: [],
        reclaimedTasks: [],
        deadLetteredTasks: [],
      };
    }

    // 5. Re-lock and re-verify expired task_queue rows in canonical order
    // (WORKFLOW_TURN before ACTIVITY within each run, for a deterministic per-run processing order)
    const tasksRes = await client.query<
      DeadLetterTaskRowLike & { run_id: string; cancel_requested: boolean; lease_owner: string | null }
    >(
      `SELECT id, tenant_id, namespace, queue_name, queue_mode, task_type,
              run_id, scheduled_seq, command_id, activity_name, payload_json,
              cancel_requested, attempt, max_attempts, lease_owner, trace_context
       FROM chronograph.task_queue
       WHERE id = ANY($1::bigint[])
         AND run_id = ANY($2::uuid[])
         AND status = 'LEASED'
         AND leased_until < now()
       ORDER BY run_id ASC, CASE WHEN task_type = 'WORKFLOW_TURN' THEN 0 ELSE 1 END, id ASC
       FOR UPDATE`,
      [candidateTaskIds, [...lockedRunMap.keys()]],
    );

    for (const task of tasksRes.rows) {
      const run = lockedRunMap.get(task.run_id)!;
      const isRunnable = isRunnableStatus(run.status);
      const action = resolveExpiredLease({ ...task, runStatus: run.status });
      if (action === "RETIRE") {
        await client.query("DELETE FROM chronograph.task_queue WHERE id = $1", [task.id]);
        continue;
      }
      if (action === "RECLAIM") {
        const backoffMs = computeRetryBackoffMs(task.attempt);
        await client.query(
          `UPDATE chronograph.task_queue
           SET status = 'PENDING',
               lease_owner = NULL,
               leased_until = NULL,
               available_at = now() + ($2 || ' milliseconds')::interval,
               last_error = $3::jsonb
           WHERE id = $1`,
          [
            task.id,
            String(backoffMs),
            JSON.stringify({
              name: "LeaseExpiredError",
              message: `Lease expired while owned by ${task.lease_owner ?? "unknown"}`,
              code: "LEASE_EXPIRED",
              retryable: true,
            }),
          ],
        );
        reclaimedCount += 1;
        reclaimedTasks.push({
          taskId: task.id,
          runId: task.run_id,
          queueName: task.queue_name,
          taskType: task.task_type,
          previousOwner: task.lease_owner,
          traceContext: task.trace_context,
        });
        if (isRunnable) {
          wakeups.push({
            tenantId: task.tenant_id,
            queueName: task.queue_name,
            queueMode: task.queue_mode,
            taskType: task.task_type,
            runId: task.run_id,
          });
        }
      } else {
        const timeoutErr = {
          name: "LeaseExpiredError",
          message: `Task exhausted ${task.max_attempts} attempts after repeated lease expirations`,
          code: "LEASE_EXPIRED_EXHAUSTED",
          retryable: false,
        };
        const archived = await archiveDeadLetterTask(client, {
          task: mapDeadLetterTaskInput(task),
          run: {
            id: run.id,
            tenantId: run.tenant_id,
            namespace: run.namespace,
            queueName: run.queue_name,
            isShadow: run.is_shadow,
            status: run.status,
            lastSeq: run.last_seq,
          },
          error: timeoutErr,
          failureReason: "LEASE_EXPIRED_EXHAUSTED",
        });
        run.last_seq = archived.nextSeq;
        run.status = archived.runStatus;
        wakeups.push(...archived.wakeups);
        deadLetteredTasks.push({
          taskId: task.id,
          runId: task.run_id,
          queueName: task.queue_name,
          taskType: task.task_type,
          traceContext: task.trace_context,
        });
        deadLetteredCount += 1;
      }
    }

    return { reclaimedCount, deadLetteredCount, wakeups, reclaimedTasks, deadLetteredTasks };
  });
}

/**
 * Two-phase lock-order-safe safety sweeper ensuring unconsumed pending_signals always have an active WORKFLOW_TURN:
 *   Phase A: unlocked candidate scan for runs with aged unconsumed pending_signals and no active WORKFLOW_TURN.
 *   Phase B: lock distinct workflow_runs ORDER BY id ASC FOR UPDATE SKIP LOCKED (#1),
 *            re-verify status & unconsumed pending_signals (#4), then enqueue with enqueueCoalescedWorkflowTurn (#5).
 */
export async function sweepUnconsumedSignalsBatch(
  pool: pg.Pool,
  batchSize = 100,
): Promise<{ coalescedCount: number; wakeups: WakeupHint[] }> {
  const candRes = await pool.query<{ run_id: string }>(
    `SELECT DISTINCT r.id AS run_id
     FROM chronograph.pending_signals s
     JOIN chronograph.workflow_runs r
       ON r.tenant_id = s.tenant_id
      AND r.namespace = s.namespace
      AND r.workflow_id = s.workflow_id
      AND r.is_shadow = false
      AND r.status IN ('RUNNING', 'SUSPENDED')
     WHERE s.consumed_at IS NULL
       AND s.created_at <= now() - interval '250 milliseconds'
       AND NOT EXISTS (
         SELECT 1 FROM chronograph.task_queue t
         WHERE t.run_id = r.id
           AND t.task_type = 'WORKFLOW_TURN'
           AND t.status IN ('PENDING', 'LEASED')
       )
     LIMIT $1`,
    [batchSize],
  );
  if (candRes.rows.length === 0) return { coalescedCount: 0, wakeups: [] };

  const candidateRunIds = candRes.rows.map((r) => r.run_id).sort();

  return withSystemTx(pool, async (client) => {
    const wakeups: WakeupHint[] = [];
    let coalescedCount = 0;

    // 1. Lock workflow_runs FIRST in ascending ID order with SKIP LOCKED and re-verify runnable status
    const runsRes = await client.query<{
      id: string;
      tenant_id: string;
      namespace: string;
      workflow_id: string;
      queue_name: string;
      is_shadow: boolean;
      status: WorkflowRunStatus;
    }>(
      `SELECT id, tenant_id, namespace, workflow_id, queue_name, is_shadow, status
       FROM chronograph.workflow_runs
       WHERE id = ANY($1::uuid[])
         AND is_shadow = false
         AND status IN ('RUNNING', 'SUSPENDED')
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED`,
      [candidateRunIds],
    );

    for (const run of runsRes.rows) {
      // 4. Re-verify unconsumed pending_signals under lock before touching task_queue (#5)
      const sigRes = await client.query<{ id: string }>(
        `SELECT id
         FROM chronograph.pending_signals
         WHERE tenant_id = $1
           AND namespace = $2
           AND workflow_id = $3
           AND consumed_at IS NULL
         ORDER BY id ASC
         LIMIT 1
         FOR UPDATE`,
        [run.tenant_id, run.namespace, run.workflow_id],
      );
      if (sigRes.rows.length === 0) continue;

      // 5. Enqueue coalesced WORKFLOW_TURN (also marks has_pending_events if already leased)
      const { enqueued } = await enqueueCoalescedWorkflowTurn(client, toTurnRunRef(run));
      if (enqueued) {
        coalescedCount += 1;
        wakeups.push({
          tenantId: run.tenant_id,
          queueName: run.queue_name,
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
          runId: run.id,
        });
      }
    }
    return { coalescedCount, wakeups };
  });
}
