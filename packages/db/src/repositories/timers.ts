import type pg from "pg";
import type { TimerKind, TraceContext } from "@chronograph/protocol";
import { appendWorkflowEvent } from "./events.js";
import { computeRetryBackoffMs, enqueueCoalescedWorkflowTurn, type WakeupHint } from "./tasks.js";

/**
 * Two-phase lock-order-safe timer sweeper:
 *   Phase A: unlocked candidate scan for up to `batchSize` due timers.
 *   Phase B: lock distinct workflow_runs ORDER BY id ASC FOR UPDATE SKIP LOCKED (#1),
 *            then lock & re-verify approval_requests (#2) -> timers (#3) -> task_queue (#5) -> events (#6).
 */
export async function sweepDueTimersBatch(
  pool: pg.Pool,
  batchSize = 100,
): Promise<{ firedCount: number; candidateCount: number; wakeups: WakeupHint[]; maxLagMs: number }> {
  const candRes = await pool.query<{ id: string; run_id: string }>(
    `SELECT id, run_id
     FROM chronograph.timers
     WHERE fired_at IS NULL
       AND canceled_at IS NULL
       AND fire_at <= now()
     ORDER BY fire_at ASC, id ASC
     LIMIT $1`,
    [batchSize],
  );
  if (candRes.rows.length === 0) {
    return { firedCount: 0, candidateCount: 0, wakeups: [], maxLagMs: 0 };
  }

  const candidateTimerIds = candRes.rows.map((r) => r.id);
  const runIds = [...new Set(candRes.rows.map((r) => r.run_id))].sort();
  const wakeups: WakeupHint[] = [];
  let firedCount = 0;
  let maxLagMs = 0;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Lock workflow_runs in ascending ID order with SKIP LOCKED
    const runsRes = await client.query<{
      id: string;
      tenant_id: string;
      namespace: string;
      queue_name: string;
      is_shadow: boolean;
      status: string;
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
      await client.query("COMMIT");
      return { firedCount: 0, candidateCount: candRes.rows.length, wakeups: [], maxLagMs: 0 };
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
      const lagMs = Math.max(0, nowMs - timer.fire_at.getTime());
      if (lagMs > maxLagMs) maxLagMs = lagMs;

      await client.query(
        "UPDATE chronograph.timers SET fired_at = now() WHERE id = $1",
        [timer.id],
      );

      let seq = run.last_seq;
      if (timer.kind === "APPROVAL_TIMEOUT") {
        const expRes = await client.query<{ id: string }>(
          `UPDATE chronograph.approval_requests
           SET status = 'EXPIRED', decided_at = now()
           WHERE run_id = $1 AND scheduled_seq = $2 AND status = 'PENDING'
           RETURNING id`,
          [run.id, timer.scheduled_seq],
        );
        if (expRes.rows.length > 0) {
          seq += 1;
          await appendWorkflowEvent(client, {
            runId: run.id,
            seq,
            tenantId: run.tenant_id,
            eventType: "APPROVAL_EXPIRED",
            commandId: timer.command_id,
            scheduledSeq: timer.scheduled_seq,
            payload: { approvalId: expRes.rows[0]!.id, approvalKey: timer.command_id },
            traceContext: timer.trace_context,
          });
        }
      } else if (timer.kind === "SIGNAL_TIMEOUT") {
        seq += 1;
        await appendWorkflowEvent(client, {
          runId: run.id,
          seq,
          tenantId: run.tenant_id,
          eventType: "SIGNAL_TIMED_OUT",
          commandId: timer.command_id,
          scheduledSeq: timer.scheduled_seq,
          payload: { signalName: timer.command_id, timeoutKey: timer.command_id },
          traceContext: timer.trace_context,
        });
      } else {
        seq += 1;
        await appendWorkflowEvent(client, {
          runId: run.id,
          seq,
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

      if (seq !== run.last_seq) {
        run.last_seq = seq;
        await client.query(
          "UPDATE chronograph.workflow_runs SET last_seq = $2 WHERE id = $1",
          [run.id, seq],
        );
        if (run.status === "RUNNING" || run.status === "SUSPENDED") {
          const { enqueued } = await enqueueCoalescedWorkflowTurn(client, {
            id: run.id,
            tenantId: run.tenant_id,
            namespace: run.namespace,
            queueName: run.queue_name,
            isShadow: run.is_shadow,
            traceContext: timer.trace_context,
          });
          if (enqueued) {
            wakeups.push({
              tenantId: run.tenant_id,
              queueName: run.queue_name,
              queueMode: run.is_shadow ? "shadow" : "live",
              taskType: "WORKFLOW_TURN",
            });
          }
        }
      }
      firedCount += 1;
    }

    await client.query("COMMIT");
    return { firedCount, candidateCount: candRes.rows.length, wakeups, maxLagMs };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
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
): Promise<{ reclaimedCount: number; deadLetteredCount: number; wakeups: WakeupHint[] }> {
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
    return { reclaimedCount: 0, deadLetteredCount: 0, wakeups: [] };
  }

  const candidateTaskIds = candRes.rows.map((r) => r.id);
  const runIds = [...new Set(candRes.rows.map((r) => r.run_id))].sort();
  const wakeups: WakeupHint[] = [];
  let reclaimedCount = 0;
  let deadLetteredCount = 0;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Lock workflow_runs first
    const runsRes = await client.query<{
      id: string;
      tenant_id: string;
      namespace: string;
      queue_name: string;
      is_shadow: boolean;
      last_seq: number;
    }>(
      `SELECT id, tenant_id, namespace, queue_name, is_shadow, last_seq
       FROM chronograph.workflow_runs
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED`,
      [runIds],
    );
    const lockedRunMap = new Map(runsRes.rows.map((r) => [r.id, r]));
    if (lockedRunMap.size === 0) {
      await client.query("COMMIT");
      return { reclaimedCount: 0, deadLetteredCount: 0, wakeups: [] };
    }

    // 5. Re-lock and re-verify expired task_queue rows
    const tasksRes = await client.query<{
      id: string;
      tenant_id: string;
      namespace: string;
      queue_name: string;
      queue_mode: "live" | "shadow";
      task_type: "WORKFLOW_TURN" | "ACTIVITY";
      run_id: string;
      scheduled_seq: number | null;
      command_id: string | null;
      activity_name: string | null;
      payload_json: unknown;
      attempt: number;
      max_attempts: number;
      lease_owner: string | null;
      trace_context: TraceContext | null;
    }>(
      `SELECT id, tenant_id, namespace, queue_name, queue_mode, task_type,
              run_id, scheduled_seq, command_id, activity_name, payload_json,
              attempt, max_attempts, lease_owner, trace_context
       FROM chronograph.task_queue
       WHERE id = ANY($1::bigint[])
         AND run_id = ANY($2::uuid[])
         AND status = 'LEASED'
         AND leased_until < now()
       FOR UPDATE`,
      [candidateTaskIds, [...lockedRunMap.keys()]],
    );

    for (const task of tasksRes.rows) {
      const run = lockedRunMap.get(task.run_id)!;
      if (task.attempt < task.max_attempts) {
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
        wakeups.push({
          tenantId: task.tenant_id,
          queueName: task.queue_name,
          queueMode: task.queue_mode,
          taskType: task.task_type,
        });
      } else {
        await client.query("DELETE FROM chronograph.task_queue WHERE id = $1", [task.id]);
        const timeoutErr = {
          name: "LeaseExpiredError",
          message: `Task exhausted ${task.max_attempts} attempts after repeated lease expirations`,
          code: "LEASE_EXPIRED_EXHAUSTED",
          retryable: false,
        };
        await client.query(
          `INSERT INTO chronograph.dead_letter_tasks (
             original_task_id, tenant_id, namespace, queue_name, queue_mode, task_type,
             run_id, scheduled_seq, command_id, activity_name, payload_json,
             attempt, max_attempts, last_error, failure_reason, trace_context
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14::jsonb,'LEASE_EXPIRED_EXHAUSTED',$15::jsonb)`,
          [
            task.id,
            task.tenant_id,
            task.namespace,
            task.queue_name,
            task.queue_mode,
            task.task_type,
            run.id,
            task.scheduled_seq,
            task.command_id,
            task.activity_name,
            JSON.stringify(task.payload_json),
            task.attempt,
            task.max_attempts,
            JSON.stringify(timeoutErr),
            task.trace_context ? JSON.stringify(task.trace_context) : null,
          ],
        );
        const nextSeq = run.last_seq + 1;
        run.last_seq = nextSeq;
        if (task.task_type === "ACTIVITY") {
          await appendWorkflowEvent(client, {
            runId: run.id,
            seq: nextSeq,
            tenantId: run.tenant_id,
            eventType: "ACTIVITY_FAILED",
            commandId: task.command_id,
            scheduledSeq: task.scheduled_seq,
            payload: { activityName: task.activity_name ?? "unknown", error: timeoutErr },
            traceContext: task.trace_context,
          });
          await client.query("UPDATE chronograph.workflow_runs SET last_seq = $2 WHERE id = $1", [
            run.id,
            nextSeq,
          ]);
          const { enqueued } = await enqueueCoalescedWorkflowTurn(client, {
            id: run.id,
            tenantId: run.tenant_id,
            namespace: run.namespace,
            queueName: run.queue_name,
            isShadow: run.is_shadow,
            traceContext: task.trace_context,
          });
          if (enqueued) {
            wakeups.push({
              tenantId: run.tenant_id,
              queueName: run.queue_name,
              queueMode: run.is_shadow ? "shadow" : "live",
              taskType: "WORKFLOW_TURN",
            });
          }
        } else {
          await appendWorkflowEvent(client, {
            runId: run.id,
            seq: nextSeq,
            tenantId: run.tenant_id,
            eventType: "WORKFLOW_FAILED",
            payload: { error: timeoutErr },
            traceContext: task.trace_context,
          });
          await client.query(
            `UPDATE chronograph.workflow_runs
             SET status = 'FAILED', last_seq = $2, has_pending_events = false,
                 error_json = $3::jsonb, updated_at = now(), completed_at = now()
             WHERE id = $1`,
            [run.id, nextSeq, JSON.stringify(timeoutErr)],
          );
        }
        deadLetteredCount += 1;
      }
    }

    await client.query("COMMIT");
    return { reclaimedCount, deadLetteredCount, wakeups };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Safety sweeper ensuring unconsumed pending_signals always have an active WORKFLOW_TURN.
 */
export async function sweepUnconsumedSignalsBatch(
  pool: pg.Pool,
  batchSize = 100,
): Promise<{ coalescedCount: number; wakeups: WakeupHint[] }> {
  const res = await pool.query<{
    run_id: string;
    tenant_id: string;
    namespace: string;
    queue_name: string;
  }>(
    `SELECT DISTINCT r.id AS run_id, r.tenant_id, r.namespace, r.queue_name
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
  if (res.rows.length === 0) return { coalescedCount: 0, wakeups: [] };

  const wakeups: WakeupHint[] = [];
  let coalescedCount = 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const row of res.rows) {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO chronograph.task_queue (
           tenant_id, namespace, queue_name, queue_mode, task_type,
           run_id, payload_json, status
         ) VALUES ($1, $2, $3, 'live', 'WORKFLOW_TURN', $4, '{}'::jsonb, 'PENDING')
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [row.tenant_id, row.namespace, row.queue_name, row.run_id],
      );
      if (ins.rows.length > 0) {
        coalescedCount += 1;
        wakeups.push({
          tenantId: row.tenant_id,
          queueName: row.queue_name,
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
        });
      }
    }
    await client.query("COMMIT");
    return { coalescedCount, wakeups };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
