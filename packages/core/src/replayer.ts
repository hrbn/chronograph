import { randomUUID } from "node:crypto";
import {
  ActivityFailureError,
  ApprovalExpiredError,
  defaultPayloadCodec,
  NonDeterminismError,
  NonRetryableError,
  SignalTimeoutError,
  toSerializedErrorEnvelope,
  type PayloadCodec,
  type QuarantineDiff,
  type SerializedErrorEnvelope,
  type WorkflowCommand,
  type WorkflowEvent,
} from "@hrbn/chronograph-protocol";
import { CommandIdScope } from "./command-id.js";
import {
  ContinueAsNewSignal,
  parseDurationMs,
  type ActivityCallOptions,
  type ActivityDescriptor,
  type ApprovalResult,
  type DurationInput,
  type StandardSchemaLike,
  type WaitForApprovalOptions,
  type WaitForSignalOptions,
  type WorkflowContext,
} from "./context.js";

export type ReplayTurnResult =
  | { kind: "SUSPEND"; commands: WorkflowCommand[]; hasRaceResolution: boolean }
  | { kind: "COMPLETE"; output: unknown; commands: WorkflowCommand[]; hasRaceResolution: boolean }
  | { kind: "CONTINUE_AS_NEW"; nextInput: unknown; commands: WorkflowCommand[]; hasRaceResolution: boolean }
  | { kind: "FAIL"; error: SerializedErrorEnvelope; commands: WorkflowCommand[]; hasRaceResolution: boolean }
  | { kind: "QUARANTINE"; diff: QuarantineDiff };

export interface ReplayTurnOptions {
  workflowRun: (ctx: WorkflowContext, input: unknown) => Promise<unknown>;
  input: unknown;
  history: WorkflowEvent[];
  workerBuildId: string;
  codec?: PayloadCodec;
  nowFn?: () => Date;
  uuidFn?: () => string;
  maxMicrotaskTicks?: number;
}

interface Deferred<T = unknown> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
  settled: boolean;
}

function createDeferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Prevent Node unhandledRejection warnings on abandoned suspended branches
  promise.catch(() => {});
  const d: Deferred<T> = {
    promise,
    resolve: (v) => {
      if (!d.settled) {
        d.settled = true;
        resolve(v);
      }
    },
    reject: (e) => {
      if (!d.settled) {
        d.settled = true;
        reject(e);
      }
    },
    settled: false,
  };
  return d;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function toErrorEnvelope(err: unknown): SerializedErrorEnvelope {
  return toSerializedErrorEnvelope(err, "WORKFLOW_ERROR", false).envelope;
}

function parentBranchPath(commandId: string): string {
  const lastSlash = commandId.lastIndexOf("/");
  return lastSlash === -1 ? "root" : commandId.slice(0, lastSlash);
}

function describeEvent(ev: WorkflowEvent): string {
  switch (ev.eventType) {
    case "ACTIVITY_SCHEDULED":
      return `ACTIVITY_SCHEDULED(${ev.payload.activityName})`;
    case "TIMER_STARTED":
      return `TIMER_STARTED(${ev.payload.timerKey})`;
    case "APPROVAL_REQUESTED":
      return `APPROVAL_REQUESTED(${ev.payload.approvalKey})`;
    default:
      return ev.eventType;
  }
}

/**
 * Deterministic microtask-quiescence turn runner.
 * - Never throws to suspend: pending primitives return unsettled Promises.
 * - Replays recorded history in turn-batch order, draining microtasks between batches.
 * - Verifies (command_id, command_type, target_name) against recorded intent events per branch scope.
 */
export async function replayWorkflowTurn(opts: ReplayTurnOptions): Promise<ReplayTurnResult> {
  const codec = opts.codec ?? defaultPayloadCodec;
  const nowFn = opts.nowFn ?? (() => new Date());
  const uuidFn = opts.uuidFn ?? (() => randomUUID());
  const maxTicks = opts.maxMicrotaskTicks ?? 10_000;

  const sortedHistory = [...opts.history].sort((a, b) => a.seq - b.seq);
  const maxHistorySeq = sortedHistory.length > 0 ? sortedHistory[sortedHistory.length - 1]!.seq : 0;

  // Build lookup indexes over recorded history
  const intentByCommandId = new Map<string, WorkflowEvent>();
  const recordedIntentsByBranch = new Map<string, WorkflowEvent[]>();
  const patchByKey = new Map<string, WorkflowEvent>();
  const raceWinnerByRaceId = new Map<string, string>();
  const terminalEvents: WorkflowEvent[] = [];

  for (const ev of sortedHistory) {
    if (
      ev.commandId &&
      (ev.eventType === "ACTIVITY_SCHEDULED" ||
        ev.eventType === "TIMER_STARTED" ||
        ev.eventType === "APPROVAL_REQUESTED" ||
        ev.eventType === "CLOCK_RECORDED" ||
        ev.eventType === "UUID_RECORDED")
    ) {
      intentByCommandId.set(ev.commandId, ev);
      // Signal timeout timers attach to their parent waitForSignal commandId (`.../timeout`)
      if (!(ev.eventType === "TIMER_STARTED" && ev.payload.kind === "SIGNAL_TIMEOUT")) {
        const branch = parentBranchPath(ev.commandId);
        const list = recordedIntentsByBranch.get(branch);
        if (list) list.push(ev);
        else recordedIntentsByBranch.set(branch, [ev]);
      }
    }
    if (ev.eventType === "PATCH_MARKER") {
      patchByKey.set(`${ev.payload.branchPath}:${ev.payload.patchId}`, ev);
    }
    if (ev.eventType === "RACE_RESOLVED") {
      raceWinnerByRaceId.set(ev.payload.raceId, ev.payload.winnerBranchKey);
    }
    if (
      ev.eventType === "ACTIVITY_COMPLETED" ||
      ev.eventType === "ACTIVITY_FAILED" ||
      ev.eventType === "TIMER_FIRED" ||
      ev.eventType === "SIGNAL_RECEIVED" ||
      ev.eventType === "SIGNAL_TIMED_OUT" ||
      ev.eventType === "APPROVAL_RESOLVED" ||
      ev.eventType === "APPROVAL_EXPIRED"
    ) {
      terminalEvents.push(ev);
    }
  }

  // Compute replay batch watermarks delimited by WORKFLOW_TURN_COMPLETED (plus final maxHistorySeq)
  const batchWatermarks: number[] = [];
  for (const ev of sortedHistory) {
    if (ev.eventType === "WORKFLOW_TURN_COMPLETED") {
      batchWatermarks.push(ev.seq);
    }
  }
  if (batchWatermarks.length === 0 || batchWatermarks[batchWatermarks.length - 1]! < maxHistorySeq) {
    batchWatermarks.push(maxHistorySeq);
  }

  const bufferedCommands: WorkflowCommand[] = [];
  const pendingByCommandId = new Map<string, Deferred>();
  const signalWaiters: Array<{
    signalName: string;
    commandId: string;
    deferred: Deferred;
    schema?: StandardSchemaLike;
    timeoutCommandId?: string;
  }> = [];
  const consumedSignalSeqs = new Set<number>();
  const settledTerminalSeqs = new Set<number>();
  const patchCache = new Map<string, boolean>();
  const branchIntentCursor = new Map<string, number>();

  function consumeBranchIntent(branchPath: string): WorkflowEvent | undefined {
    const idx = branchIntentCursor.get(branchPath) ?? 0;
    branchIntentCursor.set(branchPath, idx + 1);
    return recordedIntentsByBranch.get(branchPath)?.[idx];
  }

  // Track open scheduled commands per branch prefix so ctx.race can emit cancellations for losers
  const openScheduledByCommandId = new Map<
    string,
    { kind: "ACTIVITY" | "TIMER"; scheduledSeq: number; targetName: string }
  >();
  // Losing race branch prefixes are exempted from post-completion unconsumed-intent quarantine
  const losingRaceBranchPrefixes = new Set<string>();

  function pruneLosingRaceBranch(prefix: string): void {
    losingRaceBranchPrefixes.add(prefix);
    const slashPrefix = `${prefix}/`;
    for (let i = signalWaiters.length - 1; i >= 0; i--) {
      const w = signalWaiters[i]!;
      if (w.commandId === prefix || w.commandId.startsWith(slashPrefix)) {
        signalWaiters.splice(i, 1);
      }
    }
    for (const cmdId of [...pendingByCommandId.keys()]) {
      if (cmdId === prefix || cmdId.startsWith(slashPrefix)) {
        pendingByCommandId.delete(cmdId);
      }
    }
    for (const cmdId of [...openScheduledByCommandId.keys()]) {
      if (cmdId === prefix || cmdId.startsWith(slashPrefix)) {
        openScheduledByCommandId.delete(cmdId);
      }
    }
    for (let i = bufferedCommands.length - 1; i >= 0; i--) {
      const c = bufferedCommands[i]!;
      if (
        (c.type === "SCHEDULE_ACTIVITY" ||
          c.type === "START_TIMER" ||
          c.type === "REQUEST_APPROVAL") &&
        (c.commandId === prefix || c.commandId.startsWith(slashPrefix))
      ) {
        bufferedCommands.splice(i, 1);
      }
    }
  }

  let currentWatermark = 0;
  let inLivePhase = false;
  let hasRaceResolution = false;
  let quarantineDiff: QuarantineDiff | null = null;
  let turnCommandOps = 0;

  function guardCommandBudget(): void {
    turnCommandOps += 1;
    if (turnCommandOps > maxTicks) {
      throw new NonRetryableError(`Workflow turn exceeded command budget guard (${maxTicks})`);
    }
  }

  function matchRecordedIntent<T extends WorkflowEvent["eventType"]>(
    branchPath: string,
    commandId: string,
    expectedType: T,
    actualLabel: string,
    predicate?: (ev: Extract<WorkflowEvent, { eventType: T }>) => boolean,
  ): Extract<WorkflowEvent, { eventType: T }> | null {
    const expected = consumeBranchIntent(branchPath);
    if (!expected) return null;
    if (
      expected.commandId !== commandId ||
      expected.eventType !== expectedType ||
      (predicate && !predicate(expected as Extract<WorkflowEvent, { eventType: T }>))
    ) {
      recordDivergence(
        expected.seq,
        commandId,
        describeEvent(expected),
        actualLabel,
        expected.workerBuildId,
      );
    }
    return expected as Extract<WorkflowEvent, { eventType: T }>;
  }

  function recordDivergence(seq: number, commandId: string, expected: string, actual: string, originalBuildId: string | null): never {
    quarantineDiff = {
      seq,
      commandId,
      expected,
      actual,
      originalBuildId,
      replayBuildId: opts.workerBuildId,
    };
    throw new NonDeterminismError({ seq, commandId, expected, actual });
  }

  function resolveSignalWaiter(
    waiter: (typeof signalWaiters)[number],
    decodedPayload: unknown,
  ): void {
    if (!waiter.schema) {
      waiter.deferred.resolve(decodedPayload);
      return;
    }
    const validation = waiter.schema["~standard"].validate(decodedPayload);
    const finalize = (
      res:
        | { readonly value: unknown; readonly issues?: undefined }
        | { readonly issues: ReadonlyArray<{ readonly message: string }> },
    ) => {
      if (res.issues) {
        const msg = res.issues.map((i) => i.message).join("; ");
        waiter.deferred.reject(
          new NonRetryableError(`Signal "${waiter.signalName}" payload validation failed: ${msg}`),
        );
      } else {
        waiter.deferred.resolve(res.value);
      }
    };
    if (validation && typeof (validation as Promise<unknown>).then === "function") {
      void (validation as Promise<Parameters<typeof finalize>[0]>).then(finalize, (err) =>
        waiter.deferred.reject(err),
      );
    } else {
      finalize(validation as Parameters<typeof finalize>[0]);
    }
  }

  /**
   * Delivers the single lowest-seq unsettled terminal event (including SIGNAL_RECEIVED)
   * at or below `watermark`. Processing one event per microtask flush in strict ascending
   * `event.seq` order guarantees `ctx.race` always selects the lowest terminal `event.seq`.
   */
  function deliverNextTerminalEventUpTo(watermark: number): boolean {
    for (const ev of terminalEvents) {
      if (ev.seq > watermark) break;
      if (ev.eventType === "SIGNAL_RECEIVED") {
        if (consumedSignalSeqs.has(ev.seq)) continue;
        const waiter = signalWaiters.find(
          (w) => !w.deferred.settled && w.signalName === ev.payload.signalName,
        );
        if (!waiter) continue;
        consumedSignalSeqs.add(ev.seq);
        resolveSignalWaiter(waiter, codec.decode(ev.payload.payload));
        if (waiter.timeoutCommandId) {
          // If the signal arrived before waitForSignal first persisted its timer, remove the buffered START_TIMER
          const bufferedIdx = bufferedCommands.findIndex(
            (c) => c.type === "START_TIMER" && c.commandId === waiter.timeoutCommandId,
          );
          if (bufferedIdx !== -1) {
            bufferedCommands.splice(bufferedIdx, 1);
            pendingByCommandId.delete(waiter.timeoutCommandId);
          } else {
            const openTimer = openScheduledByCommandId.get(waiter.timeoutCommandId);
            if (openTimer) {
              if (inLivePhase) {
                bufferedCommands.push({
                  type: "CANCEL_TIMER",
                  commandId: waiter.timeoutCommandId,
                  scheduledSeq: openTimer.scheduledSeq,
                  timerKey: openTimer.targetName,
                  reason: "signal_received",
                });
              }
              openScheduledByCommandId.delete(waiter.timeoutCommandId);
            }
          }
        }
        return true;
      }

      if (settledTerminalSeqs.has(ev.seq)) continue;
      const cmdId = ev.commandId;
      if (!cmdId) continue;
      const deferred = pendingByCommandId.get(cmdId);
      if (!deferred || deferred.settled) continue;

      settledTerminalSeqs.add(ev.seq);
      openScheduledByCommandId.delete(cmdId);

      switch (ev.eventType) {
        case "ACTIVITY_COMPLETED":
          deferred.resolve(codec.decode(ev.payload.output));
          break;
        case "ACTIVITY_FAILED":
          deferred.reject(
            new ActivityFailureError(ev.payload.error.message, {
              activityName: ev.payload.activityName,
              attempt: ev.payload.attempt ?? 1,
              retryable: ev.payload.error.retryable,
              ...(ev.payload.error.details !== undefined ? { details: ev.payload.error.details } : {}),
            }),
          );
          break;
        case "TIMER_FIRED":
          deferred.resolve(undefined);
          break;
        case "SIGNAL_TIMED_OUT":
          deferred.reject(new SignalTimeoutError(ev.payload.signalName));
          break;
        case "APPROVAL_RESOLVED":
          deferred.resolve({
            decision: ev.payload.decision,
            actorId: ev.payload.actorId,
            reason: ev.payload.reason,
            receipt: ev.payload.receipt,
          } satisfies ApprovalResult);
          break;
        case "APPROVAL_EXPIRED":
          deferred.reject(new ApprovalExpiredError(ev.payload.approvalKey));
          break;
      }
      return true;
    }
    return false;
  }

  function buildContext(scope: CommandIdScope): WorkflowContext {
    return {
      activity<TInput, TOutput>(
        def: ActivityDescriptor<TInput, TOutput>,
        input: TInput,
        callOpts?: ActivityCallOptions,
      ): Promise<TOutput> {
        const commandId = scope.next("act", def.name);
        const expected = matchRecordedIntent(
          scope.path,
          commandId,
          "ACTIVITY_SCHEDULED",
          `ACTIVITY_SCHEDULED(${def.name})`,
          (ev) => ev.payload.activityName === def.name,
        );
        if (expected) {
          openScheduledByCommandId.set(commandId, {
            kind: "ACTIVITY",
            scheduledSeq: expected.seq,
            targetName: def.name,
          });
          const d = createDeferred<TOutput>();
          pendingByCommandId.set(commandId, d as Deferred);
          return d.promise;
        }

        const encodedInput = codec.encode(input);
        guardCommandBudget();
        const queueOverride = callOpts?.queue ?? def.queue;
        const configuredTimeoutMs = callOpts?.timeoutMs ?? def.timeoutMs;
        bufferedCommands.push({
          type: "SCHEDULE_ACTIVITY",
          commandId,
          activityName: def.name,
          ...(queueOverride !== undefined ? { queueName: queueOverride } : {}),
          input: encodedInput,
          maxAttempts: callOpts?.retry?.maxAttempts ?? def.retry?.maxAttempts ?? 3,
          ...(configuredTimeoutMs !== undefined ? { timeoutMs: configuredTimeoutMs } : {}),
        });
        const d = createDeferred<TOutput>();
        pendingByCommandId.set(commandId, d as Deferred);
        return d.promise;
      },

      sleep(key: string, duration: DurationInput): Promise<void> {
        const commandId = scope.next("sleep", key);
        const expected = matchRecordedIntent(
          scope.path,
          commandId,
          "TIMER_STARTED",
          `TIMER_STARTED(${key})`,
          (ev) => ev.payload.timerKey === key,
        );
        if (expected) {
          openScheduledByCommandId.set(commandId, {
            kind: "TIMER",
            scheduledSeq: expected.seq,
            targetName: key,
          });
          const d = createDeferred<void>();
          pendingByCommandId.set(commandId, d as Deferred);
          return d.promise;
        }

        guardCommandBudget();
        const durationMs = parseDurationMs(duration);
        const fireAt = new Date(nowFn().getTime() + durationMs).toISOString();
        bufferedCommands.push({
          type: "START_TIMER",
          commandId,
          timerKey: key,
          kind: "SLEEP",
          fireAt,
        });
        const d = createDeferred<void>();
        pendingByCommandId.set(commandId, d as Deferred);
        return d.promise;
      },

      waitForSignal<TPayload = unknown>(
        signalName: string,
        schemaOrOpts?: StandardSchemaLike<TPayload> | WaitForSignalOptions,
        maybeOpts?: WaitForSignalOptions,
      ): Promise<TPayload> {
        const isSchema =
          schemaOrOpts !== undefined &&
          typeof schemaOrOpts === "object" &&
          schemaOrOpts !== null &&
          "~standard" in schemaOrOpts;
        const schema = isSchema ? (schemaOrOpts as StandardSchemaLike<TPayload>) : undefined;
        const waitOpts = isSchema ? maybeOpts : (schemaOrOpts as WaitForSignalOptions | undefined);

        const commandId = scope.next("sig", signalName);
        const d = createDeferred<TPayload>();

        let timeoutCommandId: string | undefined;
        if (waitOpts?.timeout !== undefined) {
          timeoutCommandId = `${commandId}/timeout`;
          const existingTimer = intentByCommandId.get(timeoutCommandId);
          if (existingTimer) {
            if (existingTimer.eventType !== "TIMER_STARTED") {
              recordDivergence(
                existingTimer.seq,
                timeoutCommandId,
                existingTimer.eventType,
                `TIMER_STARTED(${signalName})`,
                existingTimer.workerBuildId,
              );
            }
            openScheduledByCommandId.set(timeoutCommandId, {
              kind: "TIMER",
              scheduledSeq: existingTimer.seq,
              targetName: signalName,
            });
            pendingByCommandId.set(timeoutCommandId, d as Deferred);
          } else {
            guardCommandBudget();
            const fireAt = new Date(nowFn().getTime() + parseDurationMs(waitOpts.timeout)).toISOString();
            bufferedCommands.push({
              type: "START_TIMER",
              commandId: timeoutCommandId,
              timerKey: signalName,
              kind: "SIGNAL_TIMEOUT",
              fireAt,
            });
            pendingByCommandId.set(timeoutCommandId, d as Deferred);
          }
        }

        if (!timeoutCommandId) {
          guardCommandBudget();
        }
        signalWaiters.push({
          signalName,
          commandId,
          deferred: d as Deferred,
          ...(schema !== undefined ? { schema: schema as StandardSchemaLike } : {}),
          ...(timeoutCommandId !== undefined ? { timeoutCommandId } : {}),
        });
        return d.promise;
      },

      waitForApproval(key: string, apprOpts: WaitForApprovalOptions): Promise<ApprovalResult> {
        const commandId = scope.next("appr", key);
        const expected = matchRecordedIntent(
          scope.path,
          commandId,
          "APPROVAL_REQUESTED",
          `APPROVAL_REQUESTED(${key})`,
          (ev) => ev.payload.approvalKey === key,
        );
        if (expected) {
          const d = createDeferred<ApprovalResult>();
          pendingByCommandId.set(commandId, d as Deferred);
          return d.promise;
        }

        guardCommandBudget();
        const expiresAt =
          apprOpts.timeout !== undefined
            ? new Date(nowFn().getTime() + parseDurationMs(apprOpts.timeout)).toISOString()
            : null;
        bufferedCommands.push({
          type: "REQUEST_APPROVAL",
          commandId,
          approvalKey: key,
          requiredRole: apprOpts.requiredRole,
          requirePasskey: apprOpts.requirePasskey ?? false,
          payload: apprOpts.payload,
          expiresAt,
        });
        const d = createDeferred<ApprovalResult>();
        pendingByCommandId.set(commandId, d as Deferred);
        return d.promise;
      },

      async now(): Promise<Date> {
        const commandId = scope.next("now");
        const expected = matchRecordedIntent(scope.path, commandId, "CLOCK_RECORDED", "CLOCK_RECORDED");
        if (expected) {
          return new Date(expected.payload.epochMs);
        }
        guardCommandBudget();
        const now = nowFn();
        bufferedCommands.push({
          type: "RECORD_CLOCK",
          commandId,
          isoTimestamp: now.toISOString(),
          epochMs: now.getTime(),
        });
        return now;
      },

      async randomUuid(): Promise<string> {
        const commandId = scope.next("uuid");
        const expected = matchRecordedIntent(scope.path, commandId, "UUID_RECORDED", "UUID_RECORDED");
        if (expected) {
          return expected.payload.uuid;
        }
        guardCommandBudget();
        const uuid = uuidFn();
        bufferedCommands.push({
          type: "RECORD_UUID",
          commandId,
          uuid,
        });
        return uuid;
      },

      async patched(patchId: string): Promise<boolean> {
        const key = `${scope.path}:${patchId}`;
        const cached = patchCache.get(key);
        if (cached !== undefined) return cached;

        if (patchByKey.has(key)) {
          patchCache.set(key, true);
          return true;
        }
        const cursor = branchIntentCursor.get(scope.path) ?? 0;
        const recordedCount = recordedIntentsByBranch.get(scope.path)?.length ?? 0;
        if (cursor < recordedCount) {
          // Replaying a pre-patch run that already recorded intents at or beyond this point without a PATCH_MARKER
          patchCache.set(key, false);
          return false;
        }
        guardCommandBudget();
        bufferedCommands.push({
          type: "RECORD_PATCH",
          commandId: scope.patchId(patchId),
          patchId,
          branchPath: scope.path,
        });
        patchCache.set(key, true);
        return true;
      },

      async continueAsNew(nextInput: unknown): Promise<never> {
        throw new ContinueAsNewSignal(nextInput);
      },

      async all<T extends Record<string, (ctx: WorkflowContext) => Promise<unknown>>>(
        branches: T,
      ): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
        const allIdx = scope.nextCombinatorIndex("all");
        const entries = Object.entries(branches);
        const results = await Promise.all(
          entries.map(async ([branchKey, fn]) => {
            const childCtx = buildContext(scope.child("all", allIdx, branchKey));
            const value = await fn(childCtx);
            return [branchKey, value] as const;
          }),
        );
        return Object.fromEntries(results) as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
      },

      async race<T extends Record<string, (ctx: WorkflowContext) => Promise<unknown>>>(
        branches: T,
      ): Promise<{ [K in keyof T]: { winner: K; value: Awaited<ReturnType<T[K]>> } }[keyof T]> {
        const raceIdx = scope.nextCombinatorIndex("race");
        const raceId = `${scope.path}/race:${raceIdx}`;
        const entries = Object.entries(branches);
        const recordedWinner = raceWinnerByRaceId.get(raceId);

        const branchPromises = entries.map(([branchKey, fn]) => {
          const childScope = scope.child("race", raceIdx, branchKey);
          const childCtx = buildContext(childScope);
          const p = fn(childCtx);
          p.catch(() => {});
          return { branchKey, prefix: childScope.path, promise: p };
        });

        if (recordedWinner) {
          const winnerEntry = branchPromises.find((b) => b.branchKey === recordedWinner);
          if (!winnerEntry) {
            recordDivergence(0, raceId, `RACE_RESOLVED(${recordedWinner})`, "missing branch", null);
          }
          for (const b of branchPromises) {
            if (b.branchKey !== recordedWinner) {
              losingRaceBranchPrefixes.add(b.prefix);
            }
          }
          try {
            const value = await winnerEntry.promise;
            return { winner: recordedWinner, value } as {
              [K in keyof T]: { winner: K; value: Awaited<ReturnType<T[K]>> };
            }[keyof T];
          } finally {
            for (const b of branchPromises) {
              if (b.branchKey !== recordedWinner) {
                pruneLosingRaceBranch(b.prefix);
              }
            }
          }
        }

        const settled = await Promise.race(
          branchPromises.map(async (b) => {
            try {
              const value = await b.promise;
              return { winner: b.branchKey, status: "fulfilled" as const, value };
            } catch (reason) {
              return { winner: b.branchKey, status: "rejected" as const, reason };
            }
          }),
        );

        hasRaceResolution = true;
        bufferedCommands.push({
          type: "RESOLVE_RACE",
          commandId: raceId,
          raceId,
          winnerBranchKey: settled.winner,
        });

        // Emit explicit cancellations for already-recorded open commands, then detach losing
        // branch waiters/pending deferreds/open commands/same-turn buffered commands (even when winner rejected).
        for (const loser of branchPromises) {
          if (loser.branchKey === settled.winner) continue;
          for (const [cmdId, info] of openScheduledByCommandId.entries()) {
            if (!cmdId.startsWith(`${loser.prefix}/`)) continue;
            if (info.kind === "TIMER") {
              bufferedCommands.push({
                type: "CANCEL_TIMER",
                commandId: cmdId,
                scheduledSeq: info.scheduledSeq,
                timerKey: info.targetName,
                reason: `race_lost:${raceId}`,
              });
            } else {
              bufferedCommands.push({
                type: "CANCEL_ACTIVITY",
                commandId: cmdId,
                scheduledSeq: info.scheduledSeq,
                activityName: info.targetName,
                reason: `race_lost:${raceId}`,
              });
            }
            openScheduledByCommandId.delete(cmdId);
          }
          pruneLosingRaceBranch(loser.prefix);
        }

        if (settled.status === "rejected") {
          throw settled.reason;
        }

        return { winner: settled.winner, value: settled.value } as {
          [K in keyof T]: { winner: K; value: Awaited<ReturnType<T[K]>> };
        }[keyof T];
      },
    };
  }

  let finished = false;
  let completionValue: unknown;
  let continueAsNewInput: unknown;
  let isContinueAsNew = false;
  let failureErr: unknown;
  let hasFailure = false;

  const rootCtx = buildContext(new CommandIdScope("root"));
  const runPromise = Promise.resolve()
    .then(() => opts.workflowRun(rootCtx, opts.input))
    .then(
      (val) => {
        finished = true;
        completionValue = val;
      },
      (err) => {
        if (err instanceof ContinueAsNewSignal) {
          finished = true;
          isContinueAsNew = true;
          continueAsNewInput = err.nextInput;
        } else {
          finished = true;
          hasFailure = true;
          failureErr = err;
        }
      },
    );
  void runPromise;

  const drainToQuiescence = async (): Promise<void> => {
    let batchTicks = 0;
    let prevPending = -1;
    let prevCommands = -1;
    let prevWaiters = -1;
    let idleTicks = 0;
    while (true) {
      batchTicks += 1;
      if (batchTicks > maxTicks) {
        throw new NonRetryableError(`Workflow turn exceeded microtask tick guard (${maxTicks})`);
      }
      await flushMicrotasks();
      if (finished || quarantineDiff) return;
      const delivered = deliverNextTerminalEventUpTo(currentWatermark);
      if (delivered) {
        idleTicks = 0;
        prevPending = pendingByCommandId.size;
        prevCommands = bufferedCommands.length;
        prevWaiters = signalWaiters.length;
        continue;
      }
      if (
        pendingByCommandId.size === prevPending &&
        bufferedCommands.length === prevCommands &&
        signalWaiters.length === prevWaiters
      ) {
        idleTicks += 1;
        if (idleTicks >= 2) return;
      } else {
        idleTicks = 0;
        prevPending = pendingByCommandId.size;
        prevCommands = bufferedCommands.length;
        prevWaiters = signalWaiters.length;
      }
    }
  };

  try {
    // Replay turn-batch by turn-batch in recorded seq order
    for (let i = 0; i < batchWatermarks.length; i++) {
      currentWatermark = batchWatermarks[i]!;
      inLivePhase = i === batchWatermarks.length - 1;
      await drainToQuiescence();
      if (quarantineDiff) {
        return { kind: "QUARANTINE", diff: quarantineDiff };
      }
      if (finished) break;
    }
  } catch (err) {
    if (quarantineDiff) return { kind: "QUARANTINE", diff: quarantineDiff };
    return {
      kind: "FAIL",
      error: toErrorEnvelope(err),
      commands: bufferedCommands,
      hasRaceResolution,
    };
  }

  if (quarantineDiff) {
    return { kind: "QUARANTINE", diff: quarantineDiff };
  }

  if (finished) {
    // Verify all recorded intents across non-losing branches were consumed before accepting
    // any terminal outcome (detects builds that removed a trailing step or an entire parallel branch).
    let earliestUnconsumed: WorkflowEvent | null = null;
    for (const [branchPath, intents] of recordedIntentsByBranch.entries()) {
      let inLosingRaceBranch = false;
      for (const prefix of losingRaceBranchPrefixes) {
        if (branchPath === prefix || branchPath.startsWith(`${prefix}/`)) {
          inLosingRaceBranch = true;
          break;
        }
      }
      if (inLosingRaceBranch) continue;
      const cursor = branchIntentCursor.get(branchPath) ?? 0;
      if (cursor < intents.length) {
        const missing = intents[cursor]!;
        if (!earliestUnconsumed || missing.seq < earliestUnconsumed.seq) {
          earliestUnconsumed = missing;
        }
      }
    }
    if (earliestUnconsumed) {
      const actualOutcome = isContinueAsNew
        ? "WORKFLOW_CONTINUED_AS_NEW"
        : hasFailure
          ? "WORKFLOW_FAILED"
          : "WORKFLOW_COMPLETED";
      return {
        kind: "QUARANTINE",
        diff: {
          seq: earliestUnconsumed.seq,
          commandId: earliestUnconsumed.commandId ?? "root",
          expected: describeEvent(earliestUnconsumed),
          actual: actualOutcome,
          originalBuildId: earliestUnconsumed.workerBuildId,
          replayBuildId: opts.workerBuildId,
        },
      };
    }

    if (isContinueAsNew) {
      return {
        kind: "CONTINUE_AS_NEW",
        nextInput: continueAsNewInput,
        commands: bufferedCommands,
        hasRaceResolution,
      };
    }
    if (hasFailure) {
      return {
        kind: "FAIL",
        error: toErrorEnvelope(failureErr),
        commands: bufferedCommands,
        hasRaceResolution,
      };
    }
    return {
      kind: "COMPLETE",
      output: completionValue,
      commands: bufferedCommands,
      hasRaceResolution,
    };
  }

  return {
    kind: "SUSPEND",
    commands: bufferedCommands,
    hasRaceResolution,
  };
}
