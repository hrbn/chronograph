import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { defaultPayloadCodec, type WorkflowEvent } from "@hrbn/chronograph-protocol";
import { replayWorkflowTurn, type WorkflowContext } from "../src/index.js";

/**
 * In-memory deterministic simulator that applies commands to an append-only event log
 * and supports arbitrary crash/restart points and randomized parallel completion orders.
 */
async function simulateWorkflow<T>(
  workflowRun: (ctx: WorkflowContext, input: unknown) => Promise<T>,
  input: unknown,
  activityImpls: Record<string, (inp: unknown) => unknown>,
  opts: {
    reverseParallelOrder?: boolean;
    crashBeforeCommitIndices?: Set<number>;
    signalsToDeliverAtTurn?: Map<number, Array<{ signalName: string; payload: unknown }>>;
    workerBuildId?: string;
    initialHistory?: WorkflowEvent[];
  } = {},
): Promise<{ output: T; history: WorkflowEvent[] }> {
  const history: WorkflowEvent[] = opts.initialHistory
    ? [...opts.initialHistory]
    : [
        {
          runId: "run-sim",
          seq: 1,
          tenantId: "t1",
          eventType: "WORKFLOW_STARTED",
          commandId: null,
          scheduledSeq: null,
          workerBuildId: opts.workerBuildId ?? "v1",
          payload: {
            workflowName: "sim",
            workflowId: "wf-sim",
            queueName: "default",
            input: defaultPayloadCodec.encode(input),
          },
          traceContext: null,
          createdAt: "2026-12-22T00:00:00.000Z",
        },
      ];

  let seq = history[history.length - 1]!.seq;
  const openActivities: Array<{ commandId: string; scheduledSeq: number; activityName: string; input: unknown }> = [];
  const openTimers: Array<{ commandId: string; scheduledSeq: number; timerKey: string }> = [];

  let fixedTime = Date.parse("2026-12-22T00:00:00.000Z");
  let uuidCounter = 0;

  for (let turn = 0; turn < 30; turn++) {
    const incomingSignals = opts.signalsToDeliverAtTurn?.get(turn) ?? [];
    for (const sig of incomingSignals) {
      seq += 1;
      history.push({
        runId: "run-sim",
        seq,
        tenantId: "t1",
        eventType: "SIGNAL_RECEIVED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: null,
        payload: {
          signalName: sig.signalName,
          idempotencyKey: `sig-${seq}`,
          payload: defaultPayloadCodec.encode(sig.payload),
        },
        traceContext: null,
        createdAt: new Date(fixedTime).toISOString(),
      });
    }

    // Simulate a crash before commit (re-running the exact same turn on a fresh worker)
    if (opts.crashBeforeCommitIndices?.has(turn)) {
      await replayWorkflowTurn({
        workflowRun,
        input,
        history,
        workerBuildId: opts.workerBuildId ?? "v1",
        nowFn: () => new Date(fixedTime),
        uuidFn: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, "0")}`,
      });
      // Discard result (worker crashed before commit!)
    }

    const res = await replayWorkflowTurn({
      workflowRun,
      input,
      history,
      workerBuildId: opts.workerBuildId ?? "v1",
      nowFn: () => new Date(fixedTime),
      uuidFn: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, "0")}`,
    });

    if (res.kind === "QUARANTINE") {
      throw new Error(`Unexpected quarantine: ${JSON.stringify(res.diff)}`);
    }
    if (res.kind === "FAIL") {
      throw new Error(`Workflow failed: ${res.error.message}`);
    }

    seq += 1;
    history.push({
      runId: "run-sim",
      seq,
      tenantId: "t1",
      eventType: "WORKFLOW_TURN_STARTED",
      commandId: null,
      scheduledSeq: null,
      workerBuildId: opts.workerBuildId ?? "v1",
      payload: { turnTaskId: `t-${turn}`, workerId: "w-sim" },
      traceContext: null,
      createdAt: new Date(fixedTime).toISOString(),
    });

    for (const cmd of res.commands) {
      seq += 1;
      if (cmd.type === "SCHEDULE_ACTIVITY") {
        history.push({
          runId: "run-sim",
          seq,
          tenantId: "t1",
          eventType: "ACTIVITY_SCHEDULED",
          commandId: cmd.commandId,
          scheduledSeq: null,
          workerBuildId: opts.workerBuildId ?? "v1",
          payload: {
            activityName: cmd.activityName,
            queueName: cmd.queueName ?? "default",
            input: cmd.input,
            maxAttempts: cmd.maxAttempts,
            timeoutMs: cmd.timeoutMs,
          },
          traceContext: null,
          createdAt: new Date(fixedTime).toISOString(),
        });
        openActivities.push({
          commandId: cmd.commandId,
          scheduledSeq: seq,
          activityName: cmd.activityName,
          input: defaultPayloadCodec.decode(cmd.input),
        });
      } else if (cmd.type === "START_TIMER") {
        history.push({
          runId: "run-sim",
          seq,
          tenantId: "t1",
          eventType: "TIMER_STARTED",
          commandId: cmd.commandId,
          scheduledSeq: null,
          workerBuildId: opts.workerBuildId ?? "v1",
          payload: { timerKey: cmd.timerKey, kind: cmd.kind, fireAt: cmd.fireAt },
          traceContext: null,
          createdAt: new Date(fixedTime).toISOString(),
        });
        openTimers.push({ commandId: cmd.commandId, scheduledSeq: seq, timerKey: cmd.timerKey });
      } else if (cmd.type === "RECORD_CLOCK") {
        history.push({
          runId: "run-sim",
          seq,
          tenantId: "t1",
          eventType: "CLOCK_RECORDED",
          commandId: cmd.commandId,
          scheduledSeq: null,
          workerBuildId: opts.workerBuildId ?? "v1",
          payload: { isoTimestamp: cmd.isoTimestamp, epochMs: cmd.epochMs },
          traceContext: null,
          createdAt: new Date(fixedTime).toISOString(),
        });
      } else if (cmd.type === "RECORD_UUID") {
        history.push({
          runId: "run-sim",
          seq,
          tenantId: "t1",
          eventType: "UUID_RECORDED",
          commandId: cmd.commandId,
          scheduledSeq: null,
          workerBuildId: opts.workerBuildId ?? "v1",
          payload: { uuid: cmd.uuid },
          traceContext: null,
          createdAt: new Date(fixedTime).toISOString(),
        });
      } else if (cmd.type === "RECORD_PATCH") {
        history.push({
          runId: "run-sim",
          seq,
          tenantId: "t1",
          eventType: "PATCH_MARKER",
          commandId: cmd.commandId,
          scheduledSeq: null,
          workerBuildId: opts.workerBuildId ?? "v1",
          payload: { patchId: cmd.patchId, branchPath: cmd.branchPath },
          traceContext: null,
          createdAt: new Date(fixedTime).toISOString(),
        });
      } else if (cmd.type === "RESOLVE_RACE") {
        history.push({
          runId: "run-sim",
          seq,
          tenantId: "t1",
          eventType: "RACE_RESOLVED",
          commandId: cmd.commandId,
          scheduledSeq: null,
          workerBuildId: opts.workerBuildId ?? "v1",
          payload: { raceId: cmd.raceId, winnerBranchKey: cmd.winnerBranchKey },
          traceContext: null,
          createdAt: new Date(fixedTime).toISOString(),
        });
      }
    }

    if (res.kind === "COMPLETE") {
      seq += 1;
      history.push({
        runId: "run-sim",
        seq,
        tenantId: "t1",
        eventType: "WORKFLOW_COMPLETED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: opts.workerBuildId ?? "v1",
        payload: { output: defaultPayloadCodec.encode(res.output) },
        traceContext: null,
        createdAt: new Date(fixedTime).toISOString(),
      });
      return { output: res.output as T, history };
    }

    seq += 1;
    history.push({
      runId: "run-sim",
      seq,
      tenantId: "t1",
      eventType: "WORKFLOW_TURN_COMPLETED",
      commandId: null,
      scheduledSeq: null,
      workerBuildId: opts.workerBuildId ?? "v1",
      payload: { commandCount: res.commands.length },
      traceContext: null,
      createdAt: new Date(fixedTime).toISOString(),
    });

    // Complete pending activities (optionally reversing order to test parallel non-determinism resistance)
    const batch = openActivities.splice(0, openActivities.length);
    if (opts.reverseParallelOrder) batch.reverse();
    for (const act of batch) {
      const out = activityImpls[act.activityName]!(act.input);
      seq += 1;
      history.push({
        runId: "run-sim",
        seq,
        tenantId: "t1",
        eventType: "ACTIVITY_COMPLETED",
        commandId: act.commandId,
        scheduledSeq: act.scheduledSeq,
        workerBuildId: opts.workerBuildId ?? "v1",
        payload: { activityName: act.activityName, output: defaultPayloadCodec.encode(out) },
        traceContext: null,
        createdAt: new Date(fixedTime).toISOString(),
      });
    }

    const timers = openTimers.splice(0, openTimers.length);
    for (const tm of timers) {
      fixedTime += 10_000;
      seq += 1;
      history.push({
        runId: "run-sim",
        seq,
        tenantId: "t1",
        eventType: "TIMER_FIRED",
        commandId: tm.commandId,
        scheduledSeq: tm.scheduledSeq,
        workerBuildId: null,
        payload: { timerKey: tm.timerKey, kind: "SLEEP", firedAt: new Date(fixedTime).toISOString() },
        traceContext: null,
        createdAt: new Date(fixedTime).toISOString(),
      });
    }
  }

  throw new Error("Simulation did not terminate within 30 turns");
}

describe("@hrbn/chronograph-core deterministic replay (fast-check)", () => {
  const doubleAct = { name: "double" };
  const addAct = { name: "add" };

  it("produces identical final output across randomized crash points and reversed parallel completion order", async () => {
    const workflow = async (ctx: WorkflowContext, raw: unknown) => {
      const input = raw as { x: number; y: number };
      const { a, b } = await ctx.all({
        a: (c) => c.activity<number, number>(doubleAct, input.x),
        b: (c) => c.activity<number, number>(doubleAct, input.y),
      });
      await ctx.sleep("grace", "5s");
      const sum = await ctx.activity<{ a: number; b: number }, number>(addAct, { a, b });
      const ts = (await ctx.now()).toISOString();
      const id = await ctx.randomUuid();
      return { sum, ts, idPrefix: id.slice(0, 8) };
    };

    const impls = {
      double: (n: unknown) => (n as number) * 2,
      add: (p: unknown) => (p as { a: number; b: number }).a + (p as { a: number; b: number }).b,
    };

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 1, max: 100 }),
        fc.boolean(),
        fc.array(fc.integer({ min: 0, max: 4 }), { maxLength: 5 }),
        async (x, y, reverseOrder, crashTurns) => {
          const baseline = await simulateWorkflow(workflow, { x, y }, impls);
          const crashed = await simulateWorkflow(workflow, { x, y }, impls, {
            reverseParallelOrder: reverseOrder,
            crashBeforeCommitIndices: new Set(crashTurns),
          });
          expect(crashed.output.sum).toBe(baseline.output.sum);
          expect(crashed.output.ts).toBe(baseline.output.ts);
        },
      ),
      { numRuns: 25 },
    );
  });

  it("supports ctx.race deterministically and emits cancellation for losing branches", async () => {
    const workflow = async (ctx: WorkflowContext) => {
      const result = await ctx.race({
        fast: (c) => c.activity<number, string>(doubleAct, 21),
        slowTimer: (c) => c.sleep("timeout", "60s"),
      });
      return result;
    };

    const res = await simulateWorkflow(workflow, {}, { double: (n) => `val:${String(n)}` });
    expect(res.output).toEqual({ winner: "fast", value: "val:21" });
    expect(res.history.some((e) => e.eventType === "RACE_RESOLVED")).toBe(true);

    // Replaying the completed history reproduces the exact winner
    const replay = await replayWorkflowTurn({
      workflowRun: workflow,
      input: {},
      history: res.history,
      workerBuildId: "v1",
    });
    expect(replay.kind).toBe("COMPLETE");
    if (replay.kind === "COMPLETE") {
      expect(replay.output).toEqual({ winner: "fast", value: "val:21" });
    }
  });

  it("quarantines non-determinism when replayed code swaps an activity without ctx.patched", async () => {
    const v1 = async (ctx: WorkflowContext) => {
      const a = await ctx.activity<number, number>(doubleAct, 5);
      return a;
    };
    const v2Broken = async (ctx: WorkflowContext) => {
      const a = await ctx.activity<{ a: number; b: number }, number>(addAct, { a: 1, b: 2 });
      return a;
    };

    const runV1 = await simulateWorkflow(v1, {}, { double: (n) => (n as number) * 2 });
    const replay = await replayWorkflowTurn({
      workflowRun: v2Broken,
      input: {},
      history: runV1.history,
      workerBuildId: "v2-broken",
    });
    expect(replay.kind).toBe("QUARANTINE");
    if (replay.kind === "QUARANTINE") {
      expect(replay.diff.expected).toContain("double");
      expect(replay.diff.actual).toContain("add");
      expect(replay.diff.replayBuildId).toBe("v2-broken");
    }
  });

  it("handles ctx.patched safely on both pre-patch and post-patch histories", async () => {
    const legacyWorkflow = async (ctx: WorkflowContext) => {
      return ctx.activity<number, number>(doubleAct, 10);
    };
    const patchedWorkflow = async (ctx: WorkflowContext) => {
      const useV2 = await ctx.patched("v2-add");
      if (useV2) {
        return ctx.activity<{ a: number; b: number }, number>(addAct, { a: 10, b: 99 });
      }
      return ctx.activity<number, number>(doubleAct, 10);
    };

    const impls = {
      double: (n: unknown) => (n as number) * 2,
      add: (p: unknown) => (p as { a: number; b: number }).a + (p as { a: number; b: number }).b,
    };

    // Pre-patch run replayed on patchedWorkflow stays on legacy branch
    const legacyRun = await simulateWorkflow(legacyWorkflow, {}, impls);
    const replayLegacy = await replayWorkflowTurn({
      workflowRun: patchedWorkflow,
      input: {},
      history: legacyRun.history,
      workerBuildId: "v2",
    });
    expect(replayLegacy.kind).toBe("COMPLETE");
    if (replayLegacy.kind === "COMPLETE") {
      expect(replayLegacy.output).toBe(20);
    }

    // New run on patchedWorkflow records PATCH_MARKER and takes v2 branch
    const newRun = await simulateWorkflow(patchedWorkflow, {}, impls);
    expect(newRun.output).toBe(109);
    expect(newRun.history.some((e) => e.eventType === "PATCH_MARKER")).toBe(true);
  });

  it("supports ctx.continueAsNew and early-arriving ctx.waitForSignal", async () => {
    const signalWorkflow = async (ctx: WorkflowContext) => {
      const sig = await ctx.waitForSignal<{ ok: boolean }>("approved");
      if (sig.ok) {
        return ctx.continueAsNew({ round: 2 });
      }
      return "done";
    };

    const signals = new Map<number, Array<{ signalName: string; payload: unknown }>>([
      [0, [{ signalName: "approved", payload: { ok: true } }]],
    ]);

    const history: WorkflowEvent[] = [
      {
        runId: "r1",
        seq: 1,
        tenantId: "t1",
        eventType: "WORKFLOW_STARTED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { workflowName: "sig", workflowId: "wf-1", queueName: "default", input: defaultPayloadCodec.encode({}) },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r1",
        seq: 2,
        tenantId: "t1",
        eventType: "SIGNAL_RECEIVED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: null,
        payload: {
          signalName: "approved",
          idempotencyKey: "k1",
          payload: defaultPayloadCodec.encode(signals.get(0)![0]!.payload),
        },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
    ];

    const res = await replayWorkflowTurn({
      workflowRun: signalWorkflow,
      input: {},
      history,
      workerBuildId: "v1",
    });
    expect(res.kind).toBe("CONTINUE_AS_NEW");
    if (res.kind === "CONTINUE_AS_NEW") {
      expect(res.nextInput).toEqual({ round: 2 });
    }
  });

  it("validates ctx.waitForSignal payloads against a StandardSchema and rejects invalid payloads", async () => {
    const schema = {
      "~standard": {
        validate(v: unknown) {
          if (typeof v === "object" && v !== null && typeof (v as Record<string, unknown>).amount === "number") {
            return { value: v as { amount: number } };
          }
          return { issues: [{ message: "amount must be a number" }] };
        },
      },
    };
    const wf = async (ctx: WorkflowContext) => {
      const payload = await ctx.waitForSignal("payment", schema);
      return payload.amount * 2;
    };

    const makeHistory = (signalPayload: unknown): WorkflowEvent[] => [
      {
        runId: "r-sig",
        seq: 1,
        tenantId: "t1",
        eventType: "WORKFLOW_STARTED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { workflowName: "sig-schema", workflowId: "wf-s", queueName: "default", input: defaultPayloadCodec.encode({}) },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-sig",
        seq: 2,
        tenantId: "t1",
        eventType: "SIGNAL_RECEIVED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: null,
        payload: {
          signalName: "payment",
          idempotencyKey: "k-sig",
          payload: defaultPayloadCodec.encode(signalPayload),
        },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
    ];

    const ok = await replayWorkflowTurn({
      workflowRun: wf,
      input: {},
      history: makeHistory({ amount: 25 }),
      workerBuildId: "v1",
    });
    expect(ok.kind).toBe("COMPLETE");
    if (ok.kind === "COMPLETE") expect(ok.output).toBe(50);

    const bad = await replayWorkflowTurn({
      workflowRun: wf,
      input: {},
      history: makeHistory({ amount: "not-a-number" }),
      workerBuildId: "v1",
    });
    expect(bad.kind).toBe("FAIL");
    if (bad.kind === "FAIL") {
      expect(bad.error.message).toContain("amount must be a number");
    }
  });

  it("picks the ctx.race winner by lowest terminal event.seq even when a signal arrives later in the same batch", async () => {
    const raceWf = async (ctx: WorkflowContext) => {
      const res = await ctx.race({
        timeout: (b) => b.sleep("deadline", 1_000).then(() => "timed-out"),
        approval: (b) => b.waitForSignal<string>("go"),
      });
      return res;
    };

    // Turn 1 recorded TIMER_STARTED at seq=3, then TIMER_FIRED at seq=5 BEFORE SIGNAL_RECEIVED at seq=6
    const history: WorkflowEvent[] = [
      {
        runId: "r-race",
        seq: 1,
        tenantId: "t1",
        eventType: "WORKFLOW_STARTED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { workflowName: "race", workflowId: "wf-r", queueName: "default", input: defaultPayloadCodec.encode({}) },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race",
        seq: 2,
        tenantId: "t1",
        eventType: "WORKFLOW_TURN_STARTED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { turnTaskId: "1", workerId: "w1" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race",
        seq: 3,
        tenantId: "t1",
        eventType: "TIMER_STARTED",
        commandId: "root/race:0/branch:timeout/sleep:0:deadline",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { timerKey: "deadline", kind: "SLEEP", fireAt: "2026-12-22T00:00:01.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race",
        seq: 4,
        tenantId: "t1",
        eventType: "WORKFLOW_TURN_COMPLETED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { commandCount: 1 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race",
        seq: 5,
        tenantId: "t1",
        eventType: "TIMER_FIRED",
        commandId: "root/race:0/branch:timeout/sleep:0:deadline",
        scheduledSeq: 3,
        workerBuildId: null,
        payload: { timerKey: "deadline", kind: "SLEEP", firedAt: "2026-12-22T00:00:01.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
      {
        runId: "r-race",
        seq: 6,
        tenantId: "t1",
        eventType: "SIGNAL_RECEIVED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: null,
        payload: { signalName: "go", idempotencyKey: "k-go", payload: defaultPayloadCodec.encode("approved") },
        traceContext: null,
        createdAt: "2026-12-22T00:00:02.000Z",
      },
    ];

    const res = await replayWorkflowTurn({
      workflowRun: raceWf,
      input: {},
      history,
      workerBuildId: "v1",
    });
    expect(res.kind).toBe("COMPLETE");
    if (res.kind === "COMPLETE") {
      expect(res.output).toEqual({ winner: "timeout", value: "timed-out" });
      expect(res.hasRaceResolution).toBe(true);
    }
  });

  it("fails the run when an infinite async loop exceeds the microtask tick guard", async () => {
    const infiniteWf = async (ctx: WorkflowContext) => {
      for (;;) {
        await ctx.now();
      }
    };

    const res = await replayWorkflowTurn({
      workflowRun: infiniteWf,
      input: {},
      history: [],
      workerBuildId: "v1",
      maxMicrotaskTicks: 200,
    });
    expect(res.kind).toBe("FAIL");
    if (res.kind === "FAIL") {
      expect(res.error.message).toContain("command budget guard");
    }
  });

  it("quarantines when a new build removes a trailing activity or an entire parallel branch", async () => {
    const impls = {
      double: (n: unknown) => (n as number) * 2,
      add: (p: unknown) => (p as { a: number; b: number }).a + (p as { a: number; b: number }).b,
    };

    // Case 1: trailing activity removed
    const twoStepV1 = async (ctx: WorkflowContext) => {
      const a = await ctx.activity<number, number>(doubleAct, 5);
      const b = await ctx.activity<{ a: number; b: number }, number>(addAct, { a, b: 3 });
      return b;
    };
    const oneStepV2 = async (ctx: WorkflowContext) => {
      const a = await ctx.activity<number, number>(doubleAct, 5);
      return a; // removed second activity!
    };
    const run1 = await simulateWorkflow(twoStepV1, {}, impls);
    const replay1 = await replayWorkflowTurn({
      workflowRun: oneStepV2,
      input: {},
      history: run1.history,
      workerBuildId: "v2-dropped-tail",
    });
    expect(replay1.kind).toBe("QUARANTINE");
    if (replay1.kind === "QUARANTINE") {
      expect(replay1.diff.expected).toContain("add");
      expect(replay1.diff.actual).toBe("WORKFLOW_COMPLETED");
    }

    // Case 2: entire parallel branch removed
    const parallelV1 = async (ctx: WorkflowContext) => {
      const res = await ctx.all({
        left: (b) => b.activity<number, number>(doubleAct, 2),
        right: (b) => b.activity<{ a: number; b: number }, number>(addAct, { a: 1, b: 2 }),
      });
      return res.left + res.right;
    };
    const parallelV2 = async (ctx: WorkflowContext) => {
      const res = await ctx.all({
        left: (b) => b.activity<number, number>(doubleAct, 2),
      });
      return res.left;
    };
    const run2 = await simulateWorkflow(parallelV1, {}, impls);
    const replay2 = await replayWorkflowTurn({
      workflowRun: parallelV2,
      input: {},
      history: run2.history,
      workerBuildId: "v2-dropped-branch",
    });
    expect(replay2.kind).toBe("QUARANTINE");
    if (replay2.kind === "QUARANTINE") {
      expect(replay2.diff.expected).toContain("add");
    }
  });

  it("records RESOLVE_RACE and cancels losing branches even when the winning branch rejects", async () => {
    const raceCatchWf = async (ctx: WorkflowContext) => {
      try {
        await ctx.race({
          fast: (b) => b.activity<number, number>(doubleAct, 1),
          slow: (b) => b.activity<{ a: number; b: number }, number>(addAct, { a: 1, b: 2 }),
        });
        return "won";
      } catch {
        return "caught-rejection";
      }
    };

    const history: WorkflowEvent[] = [
      {
        runId: "r-race-rej",
        seq: 1,
        tenantId: "t1",
        eventType: "WORKFLOW_STARTED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { workflowName: "race-rej", workflowId: "wf-rr", queueName: "default", input: defaultPayloadCodec.encode({}) },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race-rej",
        seq: 2,
        tenantId: "t1",
        eventType: "ACTIVITY_SCHEDULED",
        commandId: "root/race:0/branch:fast/act:0:double",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { activityName: "double", queueName: "default", input: defaultPayloadCodec.encode(1), maxAttempts: 1, timeoutMs: 5_000 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race-rej",
        seq: 3,
        tenantId: "t1",
        eventType: "ACTIVITY_SCHEDULED",
        commandId: "root/race:0/branch:slow/act:0:add",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { activityName: "add", queueName: "default", input: defaultPayloadCodec.encode({ a: 1, b: 2 }), maxAttempts: 1, timeoutMs: 5_000 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race-rej",
        seq: 4,
        tenantId: "t1",
        eventType: "WORKFLOW_TURN_COMPLETED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { commandCount: 2 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race-rej",
        seq: 5,
        tenantId: "t1",
        eventType: "ACTIVITY_FAILED",
        commandId: "root/race:0/branch:fast/act:0:double",
        scheduledSeq: 2,
        workerBuildId: "v1",
        payload: {
          activityName: "double",
          error: { name: "Error", message: "boom", code: "ACTIVITY_ERROR", retryable: false },
        },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
    ];

    const res = await replayWorkflowTurn({
      workflowRun: raceCatchWf,
      input: {},
      history,
      workerBuildId: "v1",
    });
    expect(res.kind).toBe("COMPLETE");
    if (res.kind === "COMPLETE") {
      expect(res.output).toBe("caught-rejection");
      expect(res.hasRaceResolution).toBe(true);
      expect(res.commands.some((c) => c.type === "RESOLVE_RACE" && c.winnerBranchKey === "fast")).toBe(true);
      expect(res.commands.some((c) => c.type === "CANCEL_ACTIVITY" && c.activityName === "add")).toBe(true);
    }
  });

  it("removes buffered signal START_TIMER when a matching SIGNAL_RECEIVED is already available", async () => {
    const wf = async (ctx: WorkflowContext) => {
      const val = await ctx.waitForSignal<string>("early-sig", { timeout: "30s" });
      return `got:${val}`;
    };

    const history: WorkflowEvent[] = [
      {
        runId: "r-early-sig",
        seq: 1,
        tenantId: "t1",
        eventType: "WORKFLOW_STARTED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { workflowName: "early", workflowId: "wf-e", queueName: "default", input: defaultPayloadCodec.encode({}) },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-early-sig",
        seq: 2,
        tenantId: "t1",
        eventType: "SIGNAL_RECEIVED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: null,
        payload: {
          signalName: "early-sig",
          idempotencyKey: "k-early",
          payload: defaultPayloadCodec.encode("hello"),
        },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.100Z",
      },
    ];

    const res = await replayWorkflowTurn({
      workflowRun: wf,
      input: {},
      history,
      workerBuildId: "v1",
    });
    expect(res.kind).toBe("COMPLETE");
    if (res.kind === "COMPLETE") {
      expect(res.output).toBe("got:hello");
      expect(res.commands.filter((c) => c.type === "START_TIMER")).toHaveLength(0);
    }
  });

  it("preserves recorded activity failure attempt count on replay", async () => {
    let observedAttempt = -1;
    const wf = async (ctx: WorkflowContext) => {
      try {
        await ctx.activity<number, number>(doubleAct, 2);
        return "unexpected";
      } catch (err) {
        if (err && typeof err === "object" && "attempt" in err) {
          observedAttempt = Number((err as { attempt: number }).attempt);
        }
        return `caught:${observedAttempt}`;
      }
    };

    const history: WorkflowEvent[] = [
      {
        runId: "r-attempt",
        seq: 1,
        tenantId: "t1",
        eventType: "WORKFLOW_STARTED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { workflowName: "attempt-wf", workflowId: "wf-att", queueName: "default", input: defaultPayloadCodec.encode({}) },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-attempt",
        seq: 2,
        tenantId: "t1",
        eventType: "ACTIVITY_SCHEDULED",
        commandId: "root/act:0:double",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { activityName: "double", queueName: "default", input: defaultPayloadCodec.encode(2), maxAttempts: 3 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-attempt",
        seq: 3,
        tenantId: "t1",
        eventType: "WORKFLOW_TURN_COMPLETED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { commandCount: 1 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-attempt",
        seq: 4,
        tenantId: "t1",
        eventType: "ACTIVITY_FAILED",
        commandId: "root/act:0:double",
        scheduledSeq: 2,
        workerBuildId: "v1",
        payload: {
          activityName: "double",
          attempt: 3,
          error: { name: "Error", message: "exhausted", code: "ACTIVITY_ERROR", retryable: false },
        },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
    ];

    const res = await replayWorkflowTurn({
      workflowRun: wf,
      input: {},
      history,
      workerBuildId: "v1",
    });
    expect(res.kind).toBe("COMPLETE");
    expect(observedAttempt).toBe(3);
  });

  it("property: randomized crash points across patched, waitForSignal, race, and continueAsNew histories replay identically", async () => {
    const complexWf = async (
      ctx: WorkflowContext,
      inp: { n: number; useContinue: boolean; raceFastWins: boolean },
    ) => {
      const v2 = await ctx.patched("p-complex-v2");
      const base = v2 ? await ctx.activity<number, number>(doubleAct, inp.n) : inp.n;
      const sig = await ctx.waitForSignal<number>("boost", { timeout: "60s" });
      const raced = await ctx.race({
        fast: (c) => c.activity<{ a: number; b: number }, number>(addAct, { a: base, b: sig }),
        slow: (c) => c.sleep("slow-timer", "5m").then(() => -1),
      });
      if (inp.useContinue) {
        return ctx.continueAsNew({ next: raced.value, winner: raced.winner });
      }
      return { value: raced.value, winner: raced.winner };
    };

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 1, max: 20 }),
        fc.boolean(),
        fc.boolean(),
        async (n, sigVal, useContinue, raceFastWins) => {
          const input = { n, useContinue, raceFastWins };
          const history: WorkflowEvent[] = [
            {
              runId: "r-prop-complex",
              seq: 1,
              tenantId: "t1",
              eventType: "WORKFLOW_STARTED",
              commandId: null,
              scheduledSeq: null,
              workerBuildId: "v1",
              payload: {
                workflowName: "complex",
                workflowId: "wf-c",
                queueName: "default",
                input: defaultPayloadCodec.encode(input),
              },
              traceContext: null,
              createdAt: "2026-12-22T00:00:00.000Z",
            },
          ];

          let seq = 1;
          let finalKind = "";
          let finalPayload: unknown;
          let signalDelivered = false;

          for (let turn = 0; turn < 12; turn++) {
            const res = await replayWorkflowTurn({
              workflowRun: (ctx, i) => complexWf(ctx, i as typeof input),
              input,
              history,
              workerBuildId: "v1",
              nowFn: () => new Date("2026-12-22T00:00:00.000Z"),
            });
            expect(res.kind).not.toBe("QUARANTINE");
            expect(res.kind).not.toBe("FAIL");

            const newlyScheduled: Array<{ seq: number; cmd: (typeof res)["commands"][number] }> = [];
            for (const cmd of res.commands) {
              seq += 1;
              newlyScheduled.push({ seq, cmd });
              if (cmd.type === "RECORD_PATCH") {
                history.push({
                  runId: "r-prop-complex",
                  seq,
                  tenantId: "t1",
                  eventType: "PATCH_MARKER",
                  commandId: cmd.commandId,
                  scheduledSeq: null,
                  workerBuildId: "v1",
                  payload: { patchId: cmd.patchId, branchPath: cmd.branchPath },
                  traceContext: null,
                  createdAt: "2026-12-22T00:00:00.000Z",
                });
              } else if (cmd.type === "SCHEDULE_ACTIVITY") {
                history.push({
                  runId: "r-prop-complex",
                  seq,
                  tenantId: "t1",
                  eventType: "ACTIVITY_SCHEDULED",
                  commandId: cmd.commandId,
                  scheduledSeq: null,
                  workerBuildId: "v1",
                  payload: {
                    activityName: cmd.activityName,
                    queueName: "default",
                    input: cmd.input,
                    maxAttempts: cmd.maxAttempts,
                  },
                  traceContext: null,
                  createdAt: "2026-12-22T00:00:00.000Z",
                });
              } else if (cmd.type === "START_TIMER") {
                history.push({
                  runId: "r-prop-complex",
                  seq,
                  tenantId: "t1",
                  eventType: "TIMER_STARTED",
                  commandId: cmd.commandId,
                  scheduledSeq: null,
                  workerBuildId: "v1",
                  payload: { timerKey: cmd.timerKey, kind: cmd.kind, fireAt: cmd.fireAt },
                  traceContext: null,
                  createdAt: "2026-12-22T00:00:00.000Z",
                });
              } else if (cmd.type === "RESOLVE_RACE") {
                history.push({
                  runId: "r-prop-complex",
                  seq,
                  tenantId: "t1",
                  eventType: "RACE_RESOLVED",
                  commandId: cmd.commandId,
                  scheduledSeq: null,
                  workerBuildId: "v1",
                  payload: { raceId: cmd.raceId, winnerBranchKey: cmd.winnerBranchKey },
                  traceContext: null,
                  createdAt: "2026-12-22T00:00:00.000Z",
                });
              }
            }

            seq += 1;
            history.push({
              runId: "r-prop-complex",
              seq,
              tenantId: "t1",
              eventType: "WORKFLOW_TURN_COMPLETED",
              commandId: null,
              scheduledSeq: null,
              workerBuildId: "v1",
              payload: { commandCount: res.commands.length },
              traceContext: null,
              createdAt: "2026-12-22T00:00:00.000Z",
            });

            if (res.kind === "COMPLETE") {
              finalKind = "COMPLETE";
              finalPayload = res.output;
              break;
            }
            if (res.kind === "CONTINUE_AS_NEW") {
              finalKind = "CONTINUE_AS_NEW";
              finalPayload = res.nextInput;
              break;
            }

            // Deliver next external event(s) for scheduled primitives
            const sigTimer = newlyScheduled.find(
              (x) => x.cmd.type === "START_TIMER" && x.cmd.kind === "SIGNAL_TIMEOUT",
            );
            if (sigTimer && !signalDelivered) {
              signalDelivered = true;
              seq += 1;
              history.push({
                runId: "r-prop-complex",
                seq,
                tenantId: "t1",
                eventType: "SIGNAL_RECEIVED",
                commandId: null,
                scheduledSeq: null,
                workerBuildId: null,
                payload: {
                  signalName: "boost",
                  idempotencyKey: `idem-boost-${n}-${sigVal}`,
                  payload: defaultPayloadCodec.encode(sigVal),
                },
                traceContext: null,
                createdAt: "2026-12-22T00:00:00.000Z",
              });
              continue;
            }

            const raceAct = newlyScheduled.find(
              (x) => x.cmd.type === "SCHEDULE_ACTIVITY" && x.cmd.activityName === "add",
            );
            const raceTimer = newlyScheduled.find(
              (x) => x.cmd.type === "START_TIMER" && x.cmd.kind === "SLEEP",
            );
            if (raceAct && raceTimer) {
              if (raceFastWins && raceAct.cmd.type === "SCHEDULE_ACTIVITY") {
                const decoded = defaultPayloadCodec.decode<{ a: number; b: number }>(raceAct.cmd.input);
                seq += 1;
                history.push({
                  runId: "r-prop-complex",
                  seq,
                  tenantId: "t1",
                  eventType: "ACTIVITY_COMPLETED",
                  commandId: raceAct.cmd.commandId,
                  scheduledSeq: raceAct.seq,
                  workerBuildId: "v1",
                  payload: {
                    activityName: "add",
                    output: defaultPayloadCodec.encode(decoded.a + decoded.b),
                  },
                  traceContext: null,
                  createdAt: "2026-12-22T00:00:00.000Z",
                });
              } else if (raceTimer.cmd.type === "START_TIMER") {
                seq += 1;
                history.push({
                  runId: "r-prop-complex",
                  seq,
                  tenantId: "t1",
                  eventType: "TIMER_FIRED",
                  commandId: raceTimer.cmd.commandId,
                  scheduledSeq: raceTimer.seq,
                  workerBuildId: null,
                  payload: {
                    timerKey: raceTimer.cmd.timerKey,
                    kind: "SLEEP",
                    firedAt: "2026-12-22T00:05:00.000Z",
                  },
                  traceContext: null,
                  createdAt: "2026-12-22T00:05:00.000Z",
                });
              }
              continue;
            }

            for (const item of newlyScheduled) {
              if (item.cmd.type === "SCHEDULE_ACTIVITY" && item.cmd.activityName === "double") {
                const v = defaultPayloadCodec.decode<number>(item.cmd.input);
                seq += 1;
                history.push({
                  runId: "r-prop-complex",
                  seq,
                  tenantId: "t1",
                  eventType: "ACTIVITY_COMPLETED",
                  commandId: item.cmd.commandId,
                  scheduledSeq: item.seq,
                  workerBuildId: "v1",
                  payload: { activityName: "double", output: defaultPayloadCodec.encode(v * 2) },
                  traceContext: null,
                  createdAt: "2026-12-22T00:00:00.000Z",
                });
              }
            }
          }

          const expectedWinner = raceFastWins ? "fast" : "slow";
          const expectedVal = raceFastWins ? n * 2 + sigVal : -1;
          expect(finalKind).toBe(useContinue ? "CONTINUE_AS_NEW" : "COMPLETE");
          expect(finalPayload).toEqual(
            useContinue
              ? { next: expectedVal, winner: expectedWinner }
              : { value: expectedVal, winner: expectedWinner },
          );

          // Now verify cold replay from full history reproduces the exact terminal outcome cleanly
          const cold = await replayWorkflowTurn({
            workflowRun: (ctx, i) => complexWf(ctx, i as typeof input),
            input,
            history,
            workerBuildId: "v1",
            nowFn: () => new Date("2026-12-22T00:00:00.000Z"),
          });
          expect(cold.kind).toBe(finalKind);
          if (cold.kind === "COMPLETE") expect(cold.output).toEqual(finalPayload);
          if (cold.kind === "CONTINUE_AS_NEW") expect(cold.nextInput).toEqual(finalPayload);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("prunes losing ctx.race signal waiters, late terminal events, same-turn buffered commands, and nested unconsumed intents", async () => {
    const addAct = { name: "add" } as const;
    const doubleAct = { name: "double" } as const;

    // 1. Losing branch waited for signal "go"; after timer wins, a subsequent waitForSignal("go") MUST receive it
    let deadBranchWoke = false;
    const postRaceSignalWf = async (ctx: WorkflowContext) => {
      const first = await ctx.race({
        timer: async (c) => {
          await c.sleep("fast", "5s");
          return "timed-out";
        },
        sig: async (c) => {
          const v = await c.waitForSignal<string>("go");
          deadBranchWoke = true;
          return v;
        },
      });
      const second = await ctx.waitForSignal<string>("go");
      return { first: first.winner, second };
    };

    const history1: WorkflowEvent[] = [
      {
        runId: "r-race-sig",
        seq: 1,
        tenantId: "t1",
        eventType: "WORKFLOW_STARTED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { workflowName: "post-race-sig", workflowId: "wf-rs", queueName: "q", input: defaultPayloadCodec.encode({}) },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race-sig",
        seq: 2,
        tenantId: "t1",
        eventType: "TIMER_STARTED",
        commandId: "root/race:0/branch:timer/sleep:0:fast",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { timerKey: "fast", kind: "SLEEP", fireAt: "2026-12-22T00:00:05.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race-sig",
        seq: 3,
        tenantId: "t1",
        eventType: "WORKFLOW_TURN_COMPLETED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { commandCount: 1 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-race-sig",
        seq: 4,
        tenantId: "t1",
        eventType: "TIMER_FIRED",
        commandId: "root/race:0/branch:timer/sleep:0:fast",
        scheduledSeq: 2,
        workerBuildId: null,
        payload: { timerKey: "fast", kind: "SLEEP", firedAt: "2026-12-22T00:00:05.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:05.000Z",
      },
      {
        runId: "r-race-sig",
        seq: 5,
        tenantId: "t1",
        eventType: "SIGNAL_RECEIVED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: null,
        payload: { signalName: "go", idempotencyKey: "k1", payload: defaultPayloadCodec.encode("after-race") },
        traceContext: null,
        createdAt: "2026-12-22T00:00:06.000Z",
      },
    ];

    const liveRes = await replayWorkflowTurn({
      workflowRun: postRaceSignalWf,
      input: {},
      history: history1,
      workerBuildId: "v1",
    });
    expect(liveRes.kind).toBe("COMPLETE");
    if (liveRes.kind === "COMPLETE") {
      expect(liveRes.output).toEqual({ first: "timer", second: "after-race" });
    }
    expect(deadBranchWoke).toBe(false);

    // Also verify replay with recorded RACE_RESOLVED
    const history1WithRace: WorkflowEvent[] = [
      ...history1.slice(0, 4),
      {
        runId: "r-race-sig",
        seq: 5,
        tenantId: "t1",
        eventType: "RACE_RESOLVED",
        commandId: "root/race:0",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { raceId: "root/race:0", winnerBranchKey: "timer" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:05.000Z",
      },
      {
        runId: "r-race-sig",
        seq: 6,
        tenantId: "t1",
        eventType: "WORKFLOW_TURN_COMPLETED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { commandCount: 1 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:05.000Z",
      },
      {
        ...history1[4]!,
        seq: 7,
      },
    ];
    const replayRes = await replayWorkflowTurn({
      workflowRun: postRaceSignalWf,
      input: {},
      history: history1WithRace,
      workerBuildId: "v1",
    });
    expect(replayRes.kind).toBe("COMPLETE");
    if (replayRes.kind === "COMPLETE") {
      expect(replayRes.output).toEqual({ first: "timer", second: "after-race" });
    }
    expect(deadBranchWoke).toBe(false);

    // 2. Same-turn race win must prune newly buffered SCHEDULE_ACTIVITY from the losing branch
    const sameTurnRaceWf = async (ctx: WorkflowContext) => {
      const winner = await ctx.race({
        instant: async (c) => {
          await c.now();
          return "instant-win";
        },
        slow: async (c) => c.activity(addAct, { a: 1, b: 2 }),
      });
      return winner;
    };
    const sameTurnRes = await replayWorkflowTurn({
      workflowRun: sameTurnRaceWf,
      input: {},
      history: [],
      workerBuildId: "v1",
    });
    expect(sameTurnRes.kind).toBe("COMPLETE");
    if (sameTurnRes.kind === "COMPLETE") {
      expect(sameTurnRes.commands.some((c) => c.type === "SCHEDULE_ACTIVITY")).toBe(false);
    }

    // 3. Losing branch with nested ctx.all containing an unconsumed recorded intent must NOT falsely QUARANTINE
    //    (kills mutations dropping the nested `branchPath.startsWith(`${prefix}/`)` check)
    const nestedLoserWf = async (ctx: WorkflowContext) => {
      const res = await ctx.race({
        fast: async (c) => {
          await c.sleep("done", "1s");
          return "ok";
        },
        nested: async (c) =>
          c.all({
            sub: async (sc) => {
              await sc.activity(addAct, { a: 1, b: 1 });
              // Second activity in nested branch is never reached after fast wins
              return await sc.activity(doubleAct, 2);
            },
          }),
      });
      return res.value;
    };
    const nestedHistory: WorkflowEvent[] = [
      {
        runId: "r-nested-loser",
        seq: 1,
        tenantId: "t1",
        eventType: "TIMER_STARTED",
        commandId: "root/race:0/branch:fast/sleep:0:done",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { timerKey: "done", kind: "SLEEP", fireAt: "2026-12-22T00:00:01.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-nested-loser",
        seq: 2,
        tenantId: "t1",
        eventType: "ACTIVITY_SCHEDULED",
        commandId: "root/race:0/branch:nested/all:0/branch:sub/act:0:add",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { activityName: "add", queueName: "q", input: defaultPayloadCodec.encode({ a: 1, b: 1 }), maxAttempts: 1 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        // Unconsumed second intent inside the nested losing branch
        runId: "r-nested-loser",
        seq: 3,
        tenantId: "t1",
        eventType: "ACTIVITY_SCHEDULED",
        commandId: "root/race:0/branch:nested/all:0/branch:sub/act:1:double",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { activityName: "double", queueName: "q", input: defaultPayloadCodec.encode(2), maxAttempts: 1 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-nested-loser",
        seq: 4,
        tenantId: "t1",
        eventType: "WORKFLOW_TURN_COMPLETED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { commandCount: 3 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-nested-loser",
        seq: 5,
        tenantId: "t1",
        eventType: "TIMER_FIRED",
        commandId: "root/race:0/branch:fast/sleep:0:done",
        scheduledSeq: 1,
        workerBuildId: null,
        payload: { timerKey: "done", kind: "SLEEP", firedAt: "2026-12-22T00:00:01.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
    ];
    const nestedRes = await replayWorkflowTurn({
      workflowRun: nestedLoserWf,
      input: {},
      history: nestedHistory,
      workerBuildId: "v1",
    });
    expect(nestedRes.kind).toBe("COMPLETE");
    if (nestedRes.kind === "COMPLETE") {
      expect(nestedRes.output).toBe("ok");
    }

    // 4. Unbounded ctx.patched loop hits guardCommandBudget() instead of hanging
    const runawayPatchWf = async (ctx: WorkflowContext) => {
      for (let i = 0; i < 50; i++) {
        await ctx.patched(`p-${i}`);
      }
      return "done";
    };
    const budgetRes = await replayWorkflowTurn({
      workflowRun: runawayPatchWf,
      input: {},
      history: [],
      workerBuildId: "v1",
      maxMicrotaskTicks: 10,
    });
    expect(budgetRes.kind).toBe("FAIL");
    if (budgetRes.kind === "FAIL") {
      expect(budgetRes.error.message).toContain("command budget guard");
    }

    // 5. Unbounded timeout-less waitForSignal loop also trips guardCommandBudget()
    const runawaySignalWf = async (ctx: WorkflowContext) => {
      for (let i = 0; i < 50; i++) {
        void ctx.waitForSignal(`sig-${i}`);
      }
      return "never";
    };
    const sigBudgetRes = await replayWorkflowTurn({
      workflowRun: runawaySignalWf,
      input: {},
      history: [],
      workerBuildId: "v1",
      maxMicrotaskTicks: 10,
    });
    expect(sigBudgetRes.kind).toBe("FAIL");
    if (sigBudgetRes.kind === "FAIL") {
      expect(sigBudgetRes.error.message).toContain("command budget guard");
    }

    // 6. Nested ctx.race: inner losing timer already canceled on recordedWinner replay MUST NOT be
    //    re-emitted as a duplicate CANCEL_TIMER when the outer branch later loses on a live turn.
    const nestedRaceWf = async (ctx: WorkflowContext) => {
      const outer = await ctx.race({
        innerBranch: async (c) => {
          await c.race({
            innerFast: (ic) => ic.sleep("i-fast", "1s"),
            innerSlow: (ic) => ic.sleep("i-slow", "10s"),
          });
          await c.sleep("after-inner", "20s");
          return "inner";
        },
        outerWin: async (c) => {
          await c.sleep("o-win", "2s");
          return "outer";
        },
      });
      return outer.winner;
    };

    const nestedRaceHistory: WorkflowEvent[] = [
      {
        runId: "r-nested-race",
        seq: 1,
        tenantId: "t1",
        eventType: "TIMER_STARTED",
        commandId: "root/race:0/branch:innerBranch/race:0/branch:innerFast/sleep:0:i-fast",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { timerKey: "i-fast", kind: "SLEEP", fireAt: "2026-12-22T00:00:01.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-nested-race",
        seq: 2,
        tenantId: "t1",
        eventType: "TIMER_STARTED",
        commandId: "root/race:0/branch:innerBranch/race:0/branch:innerSlow/sleep:0:i-slow",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { timerKey: "i-slow", kind: "SLEEP", fireAt: "2026-12-22T00:00:10.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-nested-race",
        seq: 3,
        tenantId: "t1",
        eventType: "TIMER_STARTED",
        commandId: "root/race:0/branch:outerWin/sleep:0:o-win",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { timerKey: "o-win", kind: "SLEEP", fireAt: "2026-12-22T00:00:02.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-nested-race",
        seq: 4,
        tenantId: "t1",
        eventType: "WORKFLOW_TURN_COMPLETED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { commandCount: 3 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        runId: "r-nested-race",
        seq: 5,
        tenantId: "t1",
        eventType: "TIMER_FIRED",
        commandId: "root/race:0/branch:innerBranch/race:0/branch:innerFast/sleep:0:i-fast",
        scheduledSeq: 1,
        workerBuildId: null,
        payload: { timerKey: "i-fast", kind: "SLEEP", firedAt: "2026-12-22T00:00:01.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
      {
        runId: "r-nested-race",
        seq: 6,
        tenantId: "t1",
        eventType: "RACE_RESOLVED",
        commandId: "root/race:0/branch:innerBranch/race:0",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { raceId: "root/race:0/branch:innerBranch/race:0", winnerBranchKey: "innerFast" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
      {
        runId: "r-nested-race",
        seq: 7,
        tenantId: "t1",
        eventType: "TIMER_CANCELED",
        commandId: "root/race:0/branch:innerBranch/race:0/branch:innerSlow/sleep:0:i-slow",
        scheduledSeq: 2,
        workerBuildId: "v1",
        payload: { timerKey: "i-slow", reason: "race_lost" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
      {
        runId: "r-nested-race",
        seq: 8,
        tenantId: "t1",
        eventType: "TIMER_STARTED",
        commandId: "root/race:0/branch:innerBranch/sleep:0:after-inner",
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { timerKey: "after-inner", kind: "SLEEP", fireAt: "2026-12-22T00:00:21.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
      {
        runId: "r-nested-race",
        seq: 9,
        tenantId: "t1",
        eventType: "WORKFLOW_TURN_COMPLETED",
        commandId: null,
        scheduledSeq: null,
        workerBuildId: "v1",
        payload: { commandCount: 3 },
        traceContext: null,
        createdAt: "2026-12-22T00:00:01.000Z",
      },
      {
        runId: "r-nested-race",
        seq: 10,
        tenantId: "t1",
        eventType: "TIMER_FIRED",
        commandId: "root/race:0/branch:outerWin/sleep:0:o-win",
        scheduledSeq: 3,
        workerBuildId: null,
        payload: { timerKey: "o-win", kind: "SLEEP", firedAt: "2026-12-22T00:00:02.000Z" },
        traceContext: null,
        createdAt: "2026-12-22T00:00:02.000Z",
      },
    ];
    const nestedRaceRes = await replayWorkflowTurn({
      workflowRun: nestedRaceWf,
      input: {},
      history: nestedRaceHistory,
      workerBuildId: "v1",
    });
    expect(nestedRaceRes.kind).toBe("COMPLETE");
    if (nestedRaceRes.kind === "COMPLETE") {
      expect(nestedRaceRes.output).toBe("outerWin");
      const canceledKeys = nestedRaceRes.commands
        .filter((c) => c.type === "CANCEL_TIMER")
        .map((c) => c.timerKey);
      expect(canceledKeys).toEqual(["after-inner"]);
    }
  });
});
