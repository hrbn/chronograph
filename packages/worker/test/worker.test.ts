import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  defaultPayloadCodec,
  type ClaimedTask,
  type CompleteActivityRequest,
  type FailTaskRequest,
} from "@chronograph/protocol";
import { defineActivity } from "@chronograph/sdk";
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

describe("@chronograph/worker", () => {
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
});
