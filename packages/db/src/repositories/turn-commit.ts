import type pg from "pg";
import {
  canonicalJsonDigest,
  MAX_OPEN_SEQ,
  type CompleteTurnRequest,
  type EncodedPayload,
  type QueueMode,
  type TraceContext,
  type WorkflowCommand,
  type WorkflowRunStatus,
} from "@hrbn/chronograph-protocol";
import { appendWorkflowEvent } from "./events.js";
import {
  enqueueCoalescedWorkflowTurn,
  isRunnableStatus,
  toQueueMode,
  toTurnRunRef,
  type WakeupHint,
} from "./run-lifecycle.js";
import { lookupTaskScope, type WorkerScope } from "./task-claim.js";

interface LockedTurnRun {
  id: string;
  workflow_id: string;
  tenant_id: string;
  namespace: string;
  workflow_name: string;
  queue_name: string;
  is_shadow: boolean;
  status: WorkflowRunStatus;
  last_seq: number;
  has_pending_events: boolean;
  trace_context: TraceContext | null;
}

interface PlannedCommand {
  cmd: WorkflowCommand;
  seq: number;
}

async function deleteFencedWorkflowTurn(
  client: pg.PoolClient,
  taskId: string,
  runId: string,
  fenceToken: string,
): Promise<{ id: string; lease_owner: string | null } | null> {
  const delRes = await client.query<{ id: string; lease_owner: string | null }>(
    `DELETE FROM chronograph.task_queue
     WHERE id = $1
       AND run_id = $2
       AND task_type = 'WORKFLOW_TURN'
       AND fence_token = $3
       AND status = 'LEASED'
     RETURNING id, lease_owner`,
    [taskId, runId, fenceToken],
  );
  return delRes.rows[0] ?? null;
}

async function applyApprovalCommands(
  client: pg.PoolClient,
  run: LockedTurnRun,
  planned: PlannedCommand[],
  isTerminalOutcome: boolean,
  outcome: CompleteTurnRequest["outcome"],
  traceCtx: TraceContext | null,
): Promise<Map<number, string>> {
  const approvalIdBySeq = new Map<number, string>();
  for (const { cmd, seq: cmdSeq } of planned) {
    if (cmd.type !== "REQUEST_APPROVAL") continue;
    const digest = canonicalJsonDigest(cmd.payload);
    const approvalInsert = await client.query<{ id: string }>(
      `INSERT INTO chronograph.approval_requests (
         tenant_id, run_id, scheduled_seq, command_id, is_shadow,
         required_role, require_passkey, payload_json, payload_digest,
         status, expires_at, trace_context
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'PENDING', $10::timestamptz, $11::jsonb)
       RETURNING id`,
      [
        run.tenant_id,
        run.id,
        cmdSeq,
        cmd.commandId,
        run.is_shadow,
        cmd.requiredRole,
        cmd.requirePasskey,
        JSON.stringify(cmd.payload),
        digest,
        cmd.expiresAt,
        traceCtx ? JSON.stringify(traceCtx) : null,
      ],
    );
    approvalIdBySeq.set(cmdSeq, approvalInsert.rows[0]!.id);
  }
  if (isTerminalOutcome) {
    await client.query(
      `UPDATE chronograph.approval_requests
       SET status = 'EXPIRED', decided_at = now(), decision_reason = $2
       WHERE run_id = $1 AND status = 'PENDING'`,
      [run.id, `Run ended (${outcome})`],
    );
  }
  return approvalIdBySeq;
}

async function applyTimerCommands(
  client: pg.PoolClient,
  run: LockedTurnRun,
  planned: PlannedCommand[],
  isTerminalOutcome: boolean,
  traceCtx: TraceContext | null,
): Promise<void> {
  for (const { cmd, seq: cmdSeq } of planned) {
    if (cmd.type === "CANCEL_TIMER") {
      await client.query(
        `UPDATE chronograph.timers
         SET canceled_at = now()
         WHERE run_id = $1 AND scheduled_seq = $2 AND fired_at IS NULL AND canceled_at IS NULL`,
        [run.id, cmd.scheduledSeq],
      );
    } else if (cmd.type === "START_TIMER") {
      await client.query(
        `INSERT INTO chronograph.timers (
           tenant_id, run_id, scheduled_seq, command_id, kind, fire_at, trace_context
         ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb)`,
        [
          run.tenant_id,
          run.id,
          cmdSeq,
          cmd.commandId,
          cmd.kind,
          cmd.fireAt,
          traceCtx ? JSON.stringify(traceCtx) : null,
        ],
      );
    } else if (cmd.type === "REQUEST_APPROVAL" && cmd.expiresAt) {
      await client.query(
        `INSERT INTO chronograph.timers (
           tenant_id, run_id, scheduled_seq, command_id, kind, fire_at, trace_context
         ) VALUES ($1, $2, $3, $4, 'APPROVAL_TIMEOUT', $5::timestamptz, $6::jsonb)`,
        [
          run.tenant_id,
          run.id,
          cmdSeq,
          cmd.commandId,
          cmd.expiresAt,
          traceCtx ? JSON.stringify(traceCtx) : null,
        ],
      );
    }
  }
  if (isTerminalOutcome) {
    await client.query(
      `UPDATE chronograph.timers
       SET canceled_at = now()
       WHERE run_id = $1 AND fired_at IS NULL AND canceled_at IS NULL`,
      [run.id],
    );
  }
}

async function applyActivityQueueCommands(
  client: pg.PoolClient,
  run: LockedTurnRun,
  planned: PlannedCommand[],
  queueMode: QueueMode,
  isTerminalOutcome: boolean,
  traceCtx: TraceContext | null,
  wakeups: WakeupHint[],
): Promise<void> {
  for (const { cmd, seq: cmdSeq } of planned) {
    if (cmd.type === "CANCEL_ACTIVITY") {
      await client.query(
        `DELETE FROM chronograph.task_queue
         WHERE run_id = $1 AND scheduled_seq = $2 AND status = 'PENDING'`,
        [run.id, cmd.scheduledSeq],
      );
      await client.query(
        `UPDATE chronograph.task_queue
         SET cancel_requested = true
         WHERE run_id = $1 AND scheduled_seq = $2 AND status = 'LEASED'`,
        [run.id, cmd.scheduledSeq],
      );
    } else if (cmd.type === "SCHEDULE_ACTIVITY") {
      const activityQueue = cmd.queueName ?? run.queue_name;
      await client.query(
        `INSERT INTO chronograph.task_queue (
           tenant_id, namespace, queue_name, queue_mode, task_type,
           run_id, scheduled_seq, command_id, activity_name, payload_json,
           status, max_attempts, timeout_ms, trace_context
         ) VALUES ($1, $2, $3, $4, 'ACTIVITY', $5, $6, $7, $8, $9::jsonb, 'PENDING', $10, $11, $12::jsonb)`,
        [
          run.tenant_id,
          run.namespace,
          activityQueue,
          queueMode,
          run.id,
          cmdSeq,
          cmd.commandId,
          cmd.activityName,
          JSON.stringify(cmd.input),
          cmd.maxAttempts,
          cmd.timeoutMs ?? null,
          traceCtx ? JSON.stringify(traceCtx) : null,
        ],
      );
      wakeups.push({
        tenantId: run.tenant_id,
        queueName: activityQueue,
        queueMode,
        taskType: "ACTIVITY",
        runId: run.id,
      });
    }
  }

  if (isTerminalOutcome) {
    await client.query(
      `DELETE FROM chronograph.task_queue
       WHERE run_id = $1 AND status = 'PENDING'`,
      [run.id],
    );
    await client.query(
      `UPDATE chronograph.task_queue
       SET cancel_requested = true
       WHERE run_id = $1 AND status = 'LEASED'`,
      [run.id],
    );
  }
}

async function createContinuedAsNewRun(
  client: pg.PoolClient,
  run: LockedTurnRun,
  nextInput: EncodedPayload,
  queueMode: QueueMode,
  traceCtx: TraceContext | null,
  wakeups: WakeupHint[],
): Promise<string> {
  // Transition current run out of active unique constraint before creating successor run + its #5 task_queue row
  await client.query(
    `UPDATE chronograph.workflow_runs
     SET status = 'CONTINUED_AS_NEW',
         has_pending_events = false,
         updated_at = now(),
         completed_at = now()
     WHERE id = $1`,
    [run.id],
  );

  const newRunRes = await client.query<{ id: string }>(
    `INSERT INTO chronograph.workflow_runs (
       workflow_id, tenant_id, namespace, workflow_name, queue_name,
       status, is_shadow, continued_from_run_id, last_seq, input_json, trace_context
     ) VALUES ($1, $2, $3, $4, $5, 'RUNNING', $6, $7, 1, $8::jsonb, $9::jsonb)
     RETURNING id`,
    [
      run.workflow_id,
      run.tenant_id,
      run.namespace,
      run.workflow_name,
      run.queue_name,
      run.is_shadow,
      run.id,
      JSON.stringify(nextInput),
      traceCtx ? JSON.stringify(traceCtx) : null,
    ],
  );
  const nextRunId = newRunRes.rows[0]!.id;

  await client.query(
    `INSERT INTO chronograph.run_fork_segments (run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq)
     VALUES ($1, 0, $2, $1, 1, $3)`,
    [nextRunId, run.tenant_id, MAX_OPEN_SEQ],
  );

  await enqueueCoalescedWorkflowTurn(client, {
    id: nextRunId,
    tenantId: run.tenant_id,
    namespace: run.namespace,
    queueName: run.queue_name,
    isShadow: run.is_shadow,
    traceContext: traceCtx,
  });
  wakeups.push({
    tenantId: run.tenant_id,
    queueName: run.queue_name,
    queueMode,
    taskType: "WORKFLOW_TURN",
    runId: nextRunId,
  });

  return nextRunId;
}

type AppendEventFn = (
  targetSeq: number,
  eventType: Parameters<typeof appendWorkflowEvent>[1]["eventType"],
  payload: unknown,
  opts?: { commandId?: string | null; scheduledSeq?: number | null },
) => Promise<void>;

async function appendPlannedTurnEvents(
  appendAt: AppendEventFn,
  run: LockedTurnRun,
  planned: PlannedCommand[],
  approvalIdBySeq: Map<number, string>,
): Promise<void> {
  for (const { cmd, seq: cmdSeq } of planned) {
    switch (cmd.type) {
      case "SCHEDULE_ACTIVITY":
        await appendAt(
          cmdSeq,
          "ACTIVITY_SCHEDULED",
          {
            activityName: cmd.activityName,
            queueName: cmd.queueName ?? run.queue_name,
            input: cmd.input,
            maxAttempts: cmd.maxAttempts,
            ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
          },
          { commandId: cmd.commandId },
        );
        break;
      case "START_TIMER":
        await appendAt(
          cmdSeq,
          "TIMER_STARTED",
          { timerKey: cmd.timerKey, kind: cmd.kind, fireAt: cmd.fireAt },
          { commandId: cmd.commandId },
        );
        break;
      case "CANCEL_TIMER":
        await appendAt(
          cmdSeq,
          "TIMER_CANCELED",
          { timerKey: cmd.timerKey, reason: cmd.reason },
          { commandId: cmd.commandId, scheduledSeq: cmd.scheduledSeq },
        );
        break;
      case "CANCEL_ACTIVITY":
        await appendAt(
          cmdSeq,
          "ACTIVITY_CANCEL_REQUESTED",
          { activityName: cmd.activityName, reason: cmd.reason },
          { commandId: cmd.commandId, scheduledSeq: cmd.scheduledSeq },
        );
        break;
      case "REQUEST_APPROVAL":
        await appendAt(
          cmdSeq,
          "APPROVAL_REQUESTED",
          {
            approvalId: approvalIdBySeq.get(cmdSeq)!,
            approvalKey: cmd.approvalKey,
            requiredRole: cmd.requiredRole,
            requirePasskey: cmd.requirePasskey,
            payload: cmd.payload,
            expiresAt: cmd.expiresAt,
          },
          { commandId: cmd.commandId },
        );
        break;
      case "RECORD_CLOCK":
        await appendAt(
          cmdSeq,
          "CLOCK_RECORDED",
          { isoTimestamp: cmd.isoTimestamp, epochMs: cmd.epochMs },
          { commandId: cmd.commandId },
        );
        break;
      case "RECORD_UUID":
        await appendAt(cmdSeq, "UUID_RECORDED", { uuid: cmd.uuid }, { commandId: cmd.commandId });
        break;
      case "RECORD_PATCH":
        await appendAt(
          cmdSeq,
          "PATCH_MARKER",
          { patchId: cmd.patchId, branchPath: cmd.branchPath },
          { commandId: cmd.commandId },
        );
        break;
      case "RESOLVE_RACE":
        await appendAt(
          cmdSeq,
          "RACE_RESOLVED",
          { raceId: cmd.raceId, winnerBranchKey: cmd.winnerBranchKey },
          { commandId: cmd.commandId },
        );
        break;
    }
  }
}

async function finalizeTurnOutcome(
  client: pg.PoolClient,
  appendAt: AppendEventFn,
  run: LockedTurnRun,
  req: CompleteTurnRequest,
  startSeq: number,
  unconsumedSignals: number,
  traceCtx: TraceContext | null,
  nextRunId: string | undefined,
  nextInputForContinue: EncodedPayload | undefined,
): Promise<number> {
  let seq = startSeq;

  if (req.outcome === "COMPLETE") {
    await appendAt(++seq, "WORKFLOW_COMPLETED", {
      output: req.output ?? { v: 1, encoding: "superjson", data: null },
    });
    await appendAt(++seq, "WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });
    await client.query(
      `UPDATE chronograph.workflow_runs
       SET status = 'COMPLETED',
           last_seq = $2,
           has_pending_events = false,
           output_json = $3::jsonb,
           updated_at = now(),
           completed_at = now()
       WHERE id = $1`,
      [run.id, seq, JSON.stringify(req.output ?? null)],
    );
  } else if (req.outcome === "FAIL") {
    await appendAt(++seq, "WORKFLOW_FAILED", { error: req.error });
    await appendAt(++seq, "WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });
    await client.query(
      `UPDATE chronograph.workflow_runs
       SET status = 'FAILED',
           last_seq = $2,
           has_pending_events = false,
           error_json = $3::jsonb,
           updated_at = now(),
           completed_at = now()
       WHERE id = $1`,
      [run.id, seq, JSON.stringify(req.error ?? null)],
    );
  } else if (req.outcome === "CONTINUE_AS_NEW" && nextRunId && nextInputForContinue) {
    await appendWorkflowEvent(client, {
      runId: nextRunId,
      seq: 1,
      tenantId: run.tenant_id,
      eventType: "WORKFLOW_STARTED",
      workerBuildId: req.workerBuildId,
      payload: {
        workflowName: run.workflow_name,
        workflowId: run.workflow_id,
        queueName: run.queue_name,
        input: nextInputForContinue,
      },
      traceContext: traceCtx,
    });

    await appendAt(++seq, "WORKFLOW_CONTINUED_AS_NEW", {
      nextRunId,
      nextInput: nextInputForContinue,
    });
    await appendAt(++seq, "WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });

    await client.query(
      `UPDATE chronograph.workflow_runs
       SET last_seq = $2,
           continued_to_run_id = $3
       WHERE id = $1`,
      [run.id, seq, nextRunId],
    );
  } else {
    // SUSPEND (non-terminal)
    await appendAt(++seq, "WORKFLOW_TURN_COMPLETED", { commandCount: req.commands.length });
    const nextStatus = run.has_pending_events || unconsumedSignals > 0 ? "RUNNING" : "SUSPENDED";
    const statusChanged = nextStatus !== run.status;

    await client.query(
      statusChanged
        ? `UPDATE chronograph.workflow_runs
           SET status = $2, last_seq = $3, has_pending_events = false, updated_at = now()
           WHERE id = $1`
        : `UPDATE chronograph.workflow_runs
           SET last_seq = $2, has_pending_events = false
           WHERE id = $1`,
      statusChanged ? [run.id, nextStatus, seq] : [run.id, seq],
    );
  }

  return seq;
}

/**
 * Completes a WORKFLOW_TURN task following strict global 6-table lock order:
 *   1. workflow_runs -> 2. approval_requests -> 3. timers -> 4. pending_signals ->
 *   5. task_queue -> 6. workflow_events.
 */
export async function completeWorkflowTurn(
  client: pg.PoolClient,
  taskId: string,
  req: CompleteTurnRequest,
  scope?: WorkerScope,
): Promise<{
  ok: boolean;
  conflict?: "FENCE_MISMATCH" | "STALE_HISTORY" | "FORBIDDEN";
  nextRunId?: string;
  runId?: string;
  workflowName?: string;
  lastSeq?: number;
  wakeups: WakeupHint[];
}> {
  const checked = await lookupTaskScope(client, taskId, scope);
  if (!checked.ok) return { ok: false, conflict: checked.conflict, wakeups: [] };

  // 1. Lock workflow_runs
  const runRes = await client.query<LockedTurnRun>(
    `SELECT id, workflow_id, tenant_id, namespace, workflow_name, queue_name,
            is_shadow, status, last_seq, has_pending_events, trace_context
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [checked.runId],
  );
  const run = runRes.rows[0];
  if (!run) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // Never execute turns for terminal or quarantined runs; retire the stale turn if still present
  if (!isRunnableStatus(run.status)) {
    await client.query(
      `DELETE FROM chronograph.task_queue
       WHERE id = $1 AND run_id = $2 AND task_type = 'WORKFLOW_TURN' AND fence_token = $3`,
      [taskId, run.id, req.fenceToken],
    );
    return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };
  }

  // Unlocked pre-check of fence_token (re-verified authoritatively at step #5 DELETE under SAVEPOINT)
  const peekTurn = await client.query<{
    id: string;
    lease_owner: string | null;
    trace_context: TraceContext | null;
  }>(
    `SELECT id, lease_owner, trace_context
     FROM chronograph.task_queue
     WHERE id = $1
       AND run_id = $2
       AND task_type = 'WORKFLOW_TURN'
       AND fence_token = $3
       AND status = 'LEASED'`,
    [taskId, run.id, req.fenceToken],
  );
  const turnPreview = peekTurn.rows[0];
  if (!turnPreview) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

  // Check unconsumed live pending_signals (#4)
  let unconsumedSignals = 0;
  if (!run.is_shadow) {
    const sigCount = await client.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt
       FROM chronograph.pending_signals
       WHERE tenant_id = $1
         AND namespace = $2
         AND workflow_id = $3
         AND consumed_at IS NULL`,
      [run.tenant_id, run.namespace, run.workflow_id],
    );
    unconsumedSignals = Number(sigCount.rows[0]?.cnt ?? "0");
  }

  const traceCtx = req.traceContext ?? turnPreview.trace_context ?? run.trace_context;
  const queueMode: QueueMode = toQueueMode(run.is_shadow);
  const wakeups: WakeupHint[] = [];

  const isTerminalOutcome =
    req.outcome === "COMPLETE" ||
    req.outcome === "FAIL" ||
    req.outcome === "CONTINUE_AS_NEW";
  const requiresStrictSeq = isTerminalOutcome || req.hasRaceResolution;

  // Fast paths that touch only #5 (task_queue) + #1 (workflow_runs): STALE_HISTORY & QUARANTINE
  if (requiresStrictSeq && (run.last_seq !== req.expectedLastSeq || unconsumedSignals > 0)) {
    const deleted = await deleteFencedWorkflowTurn(client, taskId, run.id, req.fenceToken);
    if (!deleted) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

    await enqueueCoalescedWorkflowTurn(client, toTurnRunRef(run, traceCtx));
    wakeups.push({
      tenantId: run.tenant_id,
      queueName: run.queue_name,
      queueMode,
      taskType: "WORKFLOW_TURN",
      runId: run.id,
    });
    return { ok: false, conflict: "STALE_HISTORY", wakeups, runId: run.id, workflowName: run.workflow_name };
  }

  if (req.outcome === "QUARANTINE") {
    const deleted = await deleteFencedWorkflowTurn(client, taskId, run.id, req.fenceToken);
    if (!deleted) return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };

    await client.query(
      `UPDATE chronograph.workflow_runs
       SET status = 'QUARANTINED_NONDETERMINISM',
           quarantine_diff_json = $2::jsonb,
           has_pending_events = false,
           updated_at = now()
       WHERE id = $1`,
      [run.id, JSON.stringify(req.quarantineDiff ?? {})],
    );
    return { ok: true, wakeups, runId: run.id, workflowName: run.workflow_name, lastSeq: run.last_seq };
  }

  // Pre-assign deterministic sequence numbers so DB mutations execute in strict lock order:
  // #2 approval_requests -> #3 timers -> #5 task_queue -> #6 workflow_events
  let seq = run.last_seq;
  const turnStartSeq = ++seq;
  const planned: PlannedCommand[] = req.commands.map((cmd) => ({ cmd, seq: ++seq }));

  await client.query("SAVEPOINT sp_turn_commit");

  // #2 approval_requests & #3 timers
  const approvalIdBySeq = await applyApprovalCommands(
    client,
    run,
    planned,
    isTerminalOutcome,
    req.outcome,
    traceCtx,
  );
  await applyTimerCommands(client, run, planned, isTerminalOutcome, traceCtx);

  // #5 task_queue: authoritative fenced delete of leased WORKFLOW_TURN
  const deletedTurn = await deleteFencedWorkflowTurn(client, taskId, run.id, req.fenceToken);
  if (!deletedTurn) {
    await client.query("ROLLBACK TO SAVEPOINT sp_turn_commit");
    await client.query("RELEASE SAVEPOINT sp_turn_commit");
    return { ok: false, conflict: "FENCE_MISMATCH", wakeups: [] };
  }
  await client.query("RELEASE SAVEPOINT sp_turn_commit");

  // #5 task_queue: command activity schedules, cancellations, terminal cleanup, and turn coalescing (ALL before #6)
  await applyActivityQueueCommands(client, run, planned, queueMode, isTerminalOutcome, traceCtx, wakeups);

  let nextRunId: string | undefined;
  const nextInputForContinue =
    req.outcome === "CONTINUE_AS_NEW"
      ? (req.nextInput ?? { v: 1, encoding: "superjson" as const, data: null })
      : undefined;

  if (req.outcome === "CONTINUE_AS_NEW" && nextInputForContinue) {
    nextRunId = await createContinuedAsNewRun(
      client,
      run,
      nextInputForContinue,
      queueMode,
      traceCtx,
      wakeups,
    );
  } else if (req.outcome === "SUSPEND" && (run.has_pending_events || unconsumedSignals > 0)) {
    await enqueueCoalescedWorkflowTurn(client, toTurnRunRef(run, traceCtx));
    wakeups.push({
      tenantId: run.tenant_id,
      queueName: run.queue_name,
      queueMode,
      taskType: "WORKFLOW_TURN",
      runId: run.id,
    });
  }

  // #6 workflow_events
  const appendAt: AppendEventFn = async (targetSeq, eventType, payload, opts) => {
    await appendWorkflowEvent(client, {
      runId: run.id,
      seq: targetSeq,
      tenantId: run.tenant_id,
      eventType,
      commandId: opts?.commandId ?? null,
      scheduledSeq: opts?.scheduledSeq ?? null,
      workerBuildId: req.workerBuildId,
      payload,
      traceContext: traceCtx,
    });
  };

  await appendAt(turnStartSeq, "WORKFLOW_TURN_STARTED", {
    turnTaskId: taskId,
    workerId: deletedTurn.lease_owner ?? "unknown",
  });
  await appendPlannedTurnEvents(appendAt, run, planned, approvalIdBySeq);

  seq = await finalizeTurnOutcome(
    client,
    appendAt,
    run,
    req,
    seq,
    unconsumedSignals,
    traceCtx,
    nextRunId,
    nextInputForContinue,
  );

  return {
    ok: true,
    ...(nextRunId !== undefined ? { nextRunId } : {}),
    runId: run.id,
    workflowName: run.workflow_name,
    lastSeq: seq,
    wakeups,
  };
}
