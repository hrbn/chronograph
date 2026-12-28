import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  defaultPayloadCodec,
  type ClaimedTask,
  type CompleteActivityRequest,
  type FailTaskRequest,
  type PayloadCodec,
} from "@hrbn/chronograph-protocol";
import { defineActivity, defineWorkflow } from "@hrbn/chronograph-sdk";
import { ChronographWorker, executeActivityTask, type WorkerTransport } from "../src/index.js";

function makeMockTransport(overrides: Partial<WorkerTransport> = {}): WorkerTransport {
  return {
    claimTasks: vi.fn(async () => ({ tasks: [] })),
    getRunEvents: vi.fn(async () => ({ runId: "r1", events: [] })),
    heartbeatTask: vi.fn(async () => ({
      status: 200,
      body: { ok: true as const, cancelled: false, leasedUntil: new Date().toISOString() },
    })),
    completeTask: vi.fn(async () => ({ status: 200 })),
    failTask: vi.fn(async () => ({ status: 200 })),
    releaseTask: vi.fn(async () => ({ status: 200 })),
    close: vi.fn(async () => {}),
    ...overrides,
  };
}

function makeActivityTask(overrides: Partial<ClaimedTask> = {}): ClaimedTask {
  return {
    id: "101",
    tenantId: "t1",
    namespace: "default",
    queueName: "payments",
    queueMode: "live",
    taskType: "ACTIVITY",
    runId: "run-1",
    workflowName: "vendor-payout",
    isShadow: false,
    mockOverrides: {},
    scheduledSeq: 3,
    commandId: "root/act:0:disburse-funds",
    activityName: "disburse-funds",
    payload: defaultPayloadCodec.encode({ amount: 500 }),
    fenceToken: "1",
    attempt: 1,
    maxAttempts: 3,
    leasedUntil: new Date(Date.now() + 10_000).toISOString(),
    lastSeq: 3,
    traceContext: null,
    ...overrides,
  };
}

describe("@hrbn/chronograph-worker", () => {
  const disburse = defineActivity({
    name: "disburse-funds",
    allowInShadow: false,
    input: z.object({ amount: z.number().int().positive() }),
    async run(ctx, input) {
      return { paid: input.amount, key: ctx.idempotencyKey };
    },
  });

  const readOnly = defineActivity({
    name: "fetch-invoice",
    allowInShadow: true,
    input: z.object({ invoiceId: z.string() }),
    async run(_ctx, input) {
      return { id: input.invoiceId, total: 100 };
    },
  });

  it("fails closed with UnmockedShadowActivityError on unmocked non-read-only shadow activities", async () => {
    const transport = makeMockTransport();
    const task = makeActivityTask({ queueMode: "shadow", isShadow: true, mockOverrides: {} });

    await executeActivityTask({
      task,
      activity: disburse,
      workerQueueMode: "shadow",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport,
    });

    expect(transport.failTask).toHaveBeenCalledTimes(1);
    const req = (transport.failTask as ReturnType<typeof vi.fn>).mock.calls[0]![1] as FailTaskRequest;
    expect(req.retryable).toBe(false);
    expect(req.error.code).toBe("UNMOCKED_SHADOW_ACTIVITY");
  });

  it("resolves mocked shadow activities and permits allowInShadow read-only activities", async () => {
    const transport = makeMockTransport();
    const mockedTask = makeActivityTask({
      queueMode: "shadow",
      isShadow: true,
      mockOverrides: { "disburse-funds": { output: { mockedTransferId: "tr_stub" } } },
    });

    await executeActivityTask({
      task: mockedTask,
      activity: disburse,
      workerQueueMode: "shadow",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport,
    });

    expect(transport.completeTask).toHaveBeenCalledTimes(1);
    const compReq = (transport.completeTask as ReturnType<typeof vi.fn>).mock.calls[0]![1] as CompleteActivityRequest;
    expect(defaultPayloadCodec.decode(compReq.output)).toEqual({ mockedTransferId: "tr_stub" });

    const roTask = makeActivityTask({
      queueMode: "shadow",
      isShadow: true,
      activityName: "fetch-invoice",
      payload: defaultPayloadCodec.encode({ invoiceId: "inv-9" }),
    });
    await executeActivityTask({
      task: roTask,
      activity: readOnly,
      workerQueueMode: "shadow",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport,
    });
    expect(transport.completeTask).toHaveBeenCalledTimes(2);
  });

  it("treats Zod input validation failure as NonRetryableError", async () => {
    const transport = makeMockTransport();
    const badTask = makeActivityTask({ payload: defaultPayloadCodec.encode({ amount: -5 }) });

    await executeActivityTask({
      task: badTask,
      activity: disburse,
      workerQueueMode: "live",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport,
    });

    const req = (transport.failTask as ReturnType<typeof vi.fn>).mock.calls[0]![1] as FailTaskRequest;
    expect(req.retryable).toBe(false);
    expect(req.error.code).toBe("NON_RETRYABLE");
  });

  it("aborts ActivityContext.signal when heartbeat receives 409 Conflict (lease lost)", async () => {
    let signalAborted = false;
    const slowActivity = defineActivity({
      name: "slow",
      input: z.object({}),
      async run(ctx) {
        await ctx.heartbeat({ pct: 10 });
        signalAborted = ctx.signal.aborted;
        return { ok: true };
      },
    });

    const transport = makeMockTransport({
      heartbeatTask: vi.fn(async () => ({ status: 409 })),
    });

    await executeActivityTask({
      task: makeActivityTask({ activityName: "slow", payload: defaultPayloadCodec.encode({}) }),
      activity: slowActivity,
      workerQueueMode: "live",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport,
    });

    expect(signalAborted).toBe(true);
    expect(transport.completeTask).not.toHaveBeenCalled();
  });

  it("releases prefetched unstarted tasks on stop() without burning attempt", async () => {
    let firstCall = true;
    const transport = makeMockTransport({
      claimTasks: vi.fn(async () => {
        if (!firstCall) return { tasks: [] };
        firstCall = false;
        return {
          tasks: [makeActivityTask({ id: "1" }), makeActivityTask({ id: "2" })],
        };
      }),
    });

    const workerRef: { current?: ChronographWorker } = {};
    const stopTrigger = defineActivity({
      name: "disburse-funds",
      input: z.object({ amount: z.number() }),
      async run() {
        void workerRef.current?.stop();
        return { ok: true };
      },
    });

    const worker = new ChronographWorker({
      transport,
      queueName: "payments",
      activities: [stopTrigger],
      pollWaitMs: 100,
      drainTimeoutMs: 2_000,
    });
    workerRef.current = worker;
    worker.start();
    await new Promise((r) => setTimeout(r, 150));
    await worker.stop();

    expect(transport.releaseTask).toHaveBeenCalledWith("2", { fenceToken: "1" });
  });

  it("enforces configured activity execution timeoutMs independently of lease heartbeats", async () => {
    let observedAbort = false;
    const hangingActivity = defineActivity({
      name: "hang-forever",
      input: z.object({}),
      async run(ctx) {
        ctx.signal.addEventListener("abort", () => {
          observedAbort = true;
        });
        // Permanently pending promise ignoring abort
        return new Promise<never>(() => {});
      },
    });

    const transport = makeMockTransport();
    await executeActivityTask({
      task: makeActivityTask({
        activityName: "hang-forever",
        payload: defaultPayloadCodec.encode({}),
        timeoutMs: 80,
      }),
      activity: hangingActivity,
      workerQueueMode: "live",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport,
    });

    expect(observedAbort).toBe(true);
    expect(transport.completeTask).not.toHaveBeenCalled();
    expect(transport.failTask).toHaveBeenCalledTimes(1);
    const req = (transport.failTask as ReturnType<typeof vi.fn>).mock.calls[0]![1] as FailTaskRequest;
    expect(req.retryable).toBe(true);
    expect(req.error.code).toBe("ACTIVITY_TIMEOUT");
  });

  it("matches shadow mocks using authoritative per-activity activityInvocationIndex instead of branch ordinal", async () => {
    const actB = defineActivity({
      name: "charge-card",
      input: z.object({ amount: z.number() }),
      async run() {
        throw new Error("Should be mocked in shadow");
      },
    });

    const transport = makeMockTransport();
    // commandId has branch ordinal act:1 (second activity overall), while per-activity invocation index is 0
    await executeActivityTask({
      task: makeActivityTask({
        isShadow: true,
        queueMode: "shadow",
        activityName: "charge-card",
        commandId: "root/act:1:charge-card",
        activityInvocationIndex: 0,
        mockOverrides: {
          "charge-card": [
            { invocationIndex: 0, output: { charged: "first-invocation" } },
            { invocationIndex: 1, output: { charged: "second-invocation" } },
          ],
        },
      }),
      activity: actB,
      workerQueueMode: "shadow",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport,
    });

    expect(transport.completeTask).toHaveBeenCalledTimes(1);
    const call = (transport.completeTask as ReturnType<typeof vi.fn>).mock.calls[0]![1] as {
      output: { data: unknown };
    };
    expect(call.output.data).toEqual({ charged: "first-invocation" });
  });

  it("does not abort unconfigured long-running activities while heartbeating, and rejects mismatched queueMode on WORKFLOW_TURN", async () => {
    const heartbeatingAct = defineActivity({
      name: "long-heartbeat",
      input: z.object({}),
      async run(ctx) {
        await ctx.heartbeat({ pct: 50 });
        await new Promise((r) => setTimeout(r, 40));
        await ctx.heartbeat({ pct: 100 });
        return { done: true };
      },
    });

    const actTransport = makeMockTransport();
    await executeActivityTask({
      task: makeActivityTask({
        activityName: "long-heartbeat",
        payload: defaultPayloadCodec.encode({}),
        // No timeoutMs configured — must NOT impose a spurious default deadline
      }),
      activity: heartbeatingAct,
      workerQueueMode: "live",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport: actTransport,
    });
    expect(actTransport.completeTask).toHaveBeenCalledTimes(1);
    expect(actTransport.failTask).not.toHaveBeenCalled();

    // Verify WORKFLOW_TURN enforces queueMode === worker.queueMode defensively
    const wf = defineWorkflow({
      name: "wf-mode-check",
      queue: "payments",
      input: z.object({}),
      async run() {
        return { ran: true };
      },
    });
    let claimedOnce = false;
    const turnTransport = makeMockTransport({
      claimTasks: vi.fn(async (req) => {
        if (claimedOnce || req.taskType !== "WORKFLOW_TURN") {
          await new Promise((r) => setTimeout(r, 40));
          return { tasks: [] };
        }
        claimedOnce = true;
        return {
          tasks: [
            makeActivityTask({
              id: "99",
              taskType: "WORKFLOW_TURN",
              queueMode: "shadow",
              isShadow: true,
              workflowName: "wf-mode-check",
            }),
          ],
        };
      }),
    });

    const worker = new ChronographWorker({
      transport: turnTransport,
      queueName: "payments",
      queueMode: "live",
      workflows: [wf],
      pollWaitMs: 50,
      drainTimeoutMs: 1_000,
    });
    worker.start();
    await new Promise((r) => setTimeout(r, 120));
    await worker.stop();

    expect(turnTransport.releaseTask).toHaveBeenCalledWith("99", { fenceToken: "1" });
    expect(turnTransport.completeTask).not.toHaveBeenCalled();
  });

  it("skips failTask after 409 lease loss, ignores transient 503 heartbeats, and clears deadline timer before output validation", async () => {
    // 1. 409 lease loss followed by activity throw MUST NOT emit failTask
    const abortThrowingAct = defineActivity({
      name: "abort-throw",
      input: z.object({}),
      async run(ctx) {
        await ctx.heartbeat({ pct: 10 });
        if (ctx.signal.aborted) {
          throw new Error("aborted after lease loss");
        }
        return { ok: true };
      },
    });
    const lostTransport = makeMockTransport({
      heartbeatTask: vi.fn(async () => ({ status: 409, body: { ok: false, cancelled: false } })),
    });
    await executeActivityTask({
      task: makeActivityTask({ activityName: "abort-throw", payload: defaultPayloadCodec.encode({}) }),
      activity: abortThrowingAct,
      workerQueueMode: "live",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport: lostTransport,
    });
    expect(lostTransport.completeTask).not.toHaveBeenCalled();
    expect(lostTransport.failTask).not.toHaveBeenCalled();

    // 2. Transient 503 heartbeat MUST NOT abort a healthy activity
    let abortedOn503 = false;
    const resilientAct = defineActivity({
      name: "resilient-503",
      input: z.object({}),
      async run(ctx) {
        await ctx.heartbeat({ pct: 25 });
        abortedOn503 = ctx.signal.aborted;
        return { survived: true };
      },
    });
    const transientTransport = makeMockTransport({
      heartbeatTask: vi.fn(async () => ({ status: 503, body: undefined })),
    });
    await executeActivityTask({
      task: makeActivityTask({ activityName: "resilient-503", payload: defaultPayloadCodec.encode({}) }),
      activity: resilientAct,
      workerQueueMode: "live",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport: transientTransport,
    });
    expect(abortedOn503).toBe(false);
    expect(transientTransport.completeTask).toHaveBeenCalledTimes(1);
    expect(transientTransport.failTask).not.toHaveBeenCalled();

    // 3. Deadline timer cleared immediately after activity.run so slow output validation still completes
    const slowOutputSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: async (value: unknown) => {
          await new Promise((r) => setTimeout(r, 80));
          return { value };
        },
      },
    };
    const fastAct = defineActivity({
      name: "fast-act",
      input: z.object({}),
      output: slowOutputSchema,
      async run() {
        return { ok: true };
      },
    });
    const valTransport = makeMockTransport();
    await executeActivityTask({
      task: makeActivityTask({
        activityName: "fast-act",
        payload: defaultPayloadCodec.encode({}),
        timeoutMs: 40,
      }),
      activity: fastAct,
      workerQueueMode: "live",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport: valTransport,
    });
    expect(valTransport.completeTask).toHaveBeenCalledTimes(1);
    expect(valTransport.failTask).not.toHaveBeenCalled();
  });

  it("handles oversized WORKFLOW_TURN output deterministically as FAIL and isolates concurrent dispatch errors", async () => {
    const oversizedWf = defineWorkflow({
      name: "wf-oversized",
      queue: "payments",
      input: z.object({}),
      async run() {
        return { blob: "x".repeat(300_000) };
      },
    });

    let claimed = false;
    const errors: unknown[] = [];
    const transport = makeMockTransport({
      claimTasks: vi.fn(async (req) => {
        if (claimed || req.taskType !== "WORKFLOW_TURN") {
          await new Promise((r) => setTimeout(r, 40));
          return { tasks: [] };
        }
        claimed = true;
        return {
          tasks: [
            makeActivityTask({
              id: "101",
              runId: "run-throw",
              taskType: "WORKFLOW_TURN",
              workflowName: "wf-oversized",
            }),
            makeActivityTask({
              id: "102",
              runId: "run-big",
              taskType: "WORKFLOW_TURN",
              workflowName: "wf-oversized",
            }),
          ],
        };
      }),
      getRunEvents: vi.fn(async (runId) => {
        if (runId === "run-throw") {
          throw new Error("simulated transient 500");
        }
        return {
          events: [
            {
              runId,
              seq: 1,
              tenantId: "t1",
              eventType: "WORKFLOW_STARTED",
              commandId: null,
              scheduledSeq: null,
              workerBuildId: "v1",
              payload: {
                workflowName: "wf-oversized",
                workflowId: "wf-1",
                queueName: "payments",
                input: defaultPayloadCodec.encode({}),
              },
              traceContext: null,
              createdAt: "2026-12-22T00:00:00.000Z",
            },
          ],
        };
      }),
    });

    const worker = new ChronographWorker({
      transport,
      queueName: "payments",
      queueMode: "live",
      workflows: [oversizedWf],
      concurrency: 2,
      pollWaitMs: 50,
      drainTimeoutMs: 1_000,
      onError: (err) => errors.push(err),
    });
    worker.start();
    await new Promise((r) => setTimeout(r, 150));
    await worker.stop();

    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(transport.completeTask).toHaveBeenCalledWith(
      "102",
      expect.objectContaining({
        taskType: "WORKFLOW_TURN",
        outcome: "FAIL",
        error: expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
      }),
    );

    // Oversized CONTINUE_AS_NEW nextInput also completes deterministically as FAIL with PAYLOAD_TOO_LARGE
    const oversizedCanWf = defineWorkflow({
      name: "wf-oversized-can",
      queue: "payments",
      input: z.object({}),
      async run(ctx) {
        return ctx.continueAsNew({ blob: "y".repeat(300_000) });
      },
    });
    let canClaimed = false;
    const canTransport = makeMockTransport({
      claimTasks: vi.fn(async (req) => {
        if (canClaimed || req.taskType !== "WORKFLOW_TURN") {
          await new Promise((r) => setTimeout(r, 40));
          return { tasks: [] };
        }
        canClaimed = true;
        return {
          tasks: [
            makeActivityTask({
              id: "103",
              runId: "run-can-big",
              taskType: "WORKFLOW_TURN",
              workflowName: "wf-oversized-can",
            }),
          ],
        };
      }),
      getRunEvents: vi.fn(async (runId) => ({
        events: [
          {
            runId,
            seq: 1,
            tenantId: "t1",
            eventType: "WORKFLOW_STARTED",
            commandId: null,
            scheduledSeq: null,
            workerBuildId: "v1",
            payload: {
              workflowName: "wf-oversized-can",
              workflowId: "wf-can-1",
              queueName: "payments",
              input: defaultPayloadCodec.encode({}),
            },
            traceContext: null,
            createdAt: "2026-12-22T00:00:00.000Z",
          },
        ],
      })),
    });
    const canWorker = new ChronographWorker({
      transport: canTransport,
      queueName: "payments",
      queueMode: "live",
      workflows: [oversizedCanWf],
      pollWaitMs: 50,
      drainTimeoutMs: 1_000,
    });
    canWorker.start();
    await new Promise((r) => setTimeout(r, 150));
    await canWorker.stop();
    expect(canTransport.completeTask).toHaveBeenCalledWith(
      "103",
      expect.objectContaining({
        taskType: "WORKFLOW_TURN",
        outcome: "FAIL",
        error: expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
      }),
    );

    // SIGTERM externalAbortSignal aborting an activity does not emit failTask or burn an attempt
    const drainAbort = new AbortController();
    const abortAwareAct = defineActivity({
      name: "abort-aware",
      input: z.object({}),
      async run(ctx) {
        return new Promise((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => reject(new Error("AbortError: worker draining")), {
            once: true,
          });
        });
      },
    });
    const drainTransport = makeMockTransport();
    const execPromise = executeActivityTask({
      task: makeActivityTask({ activityName: "abort-aware", payload: defaultPayloadCodec.encode({}) }),
      activity: abortAwareAct,
      workerQueueMode: "live",
      workerBuildId: "v1",
      leaseDurationMs: 10_000,
      transport: drainTransport,
      externalAbortSignal: drainAbort.signal,
    });
    setTimeout(() => drainAbort.abort(new Error("SIGTERM drain timeout reached")), 20);
    await execPromise;
    expect(drainTransport.completeTask).not.toHaveBeenCalled();
    expect(drainTransport.failTask).not.toHaveBeenCalled();
  });

  describe("WORKFLOW_TURN failures that are not crashes", () => {
    const greet = defineWorkflow({
      name: "wf-greet",
      queue: "payments",
      input: z.object({}),
      async run() {
        return { greeted: true };
      },
    });

    function startedEvents(runId: string) {
      return {
        runId,
        events: [
          {
            runId,
            seq: 1,
            tenantId: "t1",
            eventType: "WORKFLOW_STARTED" as const,
            commandId: null,
            scheduledSeq: null,
            workerBuildId: "v1",
            payload: {
              workflowName: "wf-greet",
              workflowId: "wf-greet-1",
              queueName: "payments",
              input: defaultPayloadCodec.encode({}),
            },
            traceContext: null,
            createdAt: "2026-12-27T00:00:00.000Z",
          },
        ],
      };
    }

    async function runOneTurn(
      overrides: Partial<WorkerTransport>,
      codec?: PayloadCodec,
    ): Promise<{ transport: WorkerTransport; errors: unknown[] }> {
      let claimed = false;
      const errors: unknown[] = [];
      const transport = makeMockTransport({
        claimTasks: vi.fn(async (req) => {
          if (claimed || req.taskType !== "WORKFLOW_TURN") {
            await new Promise((r) => setTimeout(r, 20));
            return { tasks: [] };
          }
          claimed = true;
          return {
            tasks: [
              makeActivityTask({ id: "201", runId: "run-turn", taskType: "WORKFLOW_TURN", workflowName: "wf-greet", fenceToken: "7" }),
            ],
          };
        }),
        getRunEvents: vi.fn(async (runId) => startedEvents(runId)),
        ...overrides,
      });
      const worker = new ChronographWorker({
        transport,
        queueName: "payments",
        queueMode: "live",
        workerBuildId: "v1",
        workflows: [greet],
        pollWaitMs: 20,
        drainTimeoutMs: 1_000,
        onError: (err) => errors.push(err),
        ...(codec ? { codec } : {}),
      });
      worker.start();
      await new Promise((r) => setTimeout(r, 120));
      await worker.stop();
      return { transport, errors };
    }

    it("reports a failed history read as a retryable failure, so the turn is retried with backoff", async () => {
      const { transport, errors } = await runOneTurn({
        getRunEvents: vi.fn(async () => {
          throw new Error("getRunEvents(run-turn) failed with status 503");
        }),
      });

      expect(transport.completeTask).not.toHaveBeenCalled();
      expect(transport.failTask).toHaveBeenCalledTimes(1);
      expect(transport.failTask).toHaveBeenCalledWith("201", {
        fenceToken: "7",
        workerBuildId: "v1",
        retryable: true,
        error: expect.objectContaining({
          code: "WORKFLOW_TURN_ERROR",
          message: "getRunEvents(run-turn) failed with status 503",
        }),
      });
      expect(errors).toEqual([expect.objectContaining({ message: "getRunEvents(run-turn) failed with status 503" })]);
    });

    it("reports a codec that throws decoding the workflow input as a retryable failure", async () => {
      const brokenCodec: PayloadCodec = {
        encode: (value) => defaultPayloadCodec.encode(value),
        decode: () => {
          throw new Error("unknown encryption key id");
        },
      };
      const { transport } = await runOneTurn({}, brokenCodec);

      expect(transport.completeTask).not.toHaveBeenCalled();
      expect(transport.failTask).toHaveBeenCalledWith(
        "201",
        expect.objectContaining({
          retryable: true,
          error: expect.objectContaining({ message: "unknown encryption key id" }),
        }),
      );
    });

    it("reports a commit the control plane rejects as a retryable failure that names the status", async () => {
      const { transport } = await runOneTurn({
        completeTask: vi.fn(async () => ({ status: 500, body: { error: "Internal Server Error" } })),
      });

      expect(transport.completeTask).toHaveBeenCalledWith("201", expect.objectContaining({ outcome: "COMPLETE" }));
      expect(transport.failTask).toHaveBeenCalledWith(
        "201",
        expect.objectContaining({
          retryable: true,
          error: expect.objectContaining({
            message: "Control plane rejected the COMPLETE commit of turn 201 with status 500: Internal Server Error",
          }),
        }),
      );
    });

    it("reports nothing when the commit gets 409, because another worker holds the turn", async () => {
      const { transport, errors } = await runOneTurn({
        completeTask: vi.fn(async () => ({ status: 409, body: { error: "FENCE_MISMATCH" } })),
      });

      expect(transport.completeTask).toHaveBeenCalledTimes(1);
      expect(transport.failTask).not.toHaveBeenCalled();
      expect(errors).toEqual([]);
    });

    it("passes an error to onError when the failure report itself is rejected", async () => {
      const { transport, errors } = await runOneTurn({
        getRunEvents: vi.fn(async () => {
          throw new Error("getRunEvents(run-turn) failed with status 503");
        }),
        failTask: vi.fn(async () => ({ status: 400 })),
      });

      expect(transport.failTask).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([
        expect.objectContaining({ message: "Control plane rejected the failure report of turn 201 with status 400" }),
        expect.objectContaining({ message: "getRunEvents(run-turn) failed with status 503" }),
      ]);
    });
  });
});
