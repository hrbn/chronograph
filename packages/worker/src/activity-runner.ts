import {
  ActivityTimeoutError,
  defaultPayloadCodec,
  NonRetryableError,
  toSerializedErrorEnvelope,
  UnmockedShadowActivityError,
  type ActivityMockSpec,
  type ClaimedTask,
  type PayloadCodec,
  type QueueMode,
  type SerializedErrorEnvelope,
} from "@hrbn/chronograph-protocol";
import { injectTraceContext } from "@hrbn/chronograph-protocol/telemetry";
import {
  validateStandardSchema,
  type ActivityContext,
  type AnyActivityDefinition,
} from "@hrbn/chronograph-sdk";
import type { WorkerTransport } from "./transport.js";

function findShadowMock(task: ClaimedTask): ActivityMockSpec | null {
  if (!task.activityName) return null;
  const entry = task.mockOverrides[task.activityName];
  if (!entry) return null;
  // Use authoritative per-activity-name run-wide invocation index populated by the Control Plane
  const idx = task.activityInvocationIndex ?? 0;
  if (Array.isArray(entry)) {
    return (
      entry.find((m) => m.invocationIndex === idx) ??
      entry.find((m) => m.invocationIndex === undefined) ??
      null
    );
  }
  if (entry.invocationIndex !== undefined && entry.invocationIndex !== idx) {
    return null;
  }
  return entry;
}

export function normalizeActivityError(err: unknown): {
  envelope: SerializedErrorEnvelope;
  retryable: boolean;
} {
  return toSerializedErrorEnvelope(err, "ACTIVITY_ERROR", true);
}

export interface ExecuteActivityOptions {
  task: ClaimedTask;
  activity: AnyActivityDefinition;
  workerQueueMode: QueueMode;
  workerBuildId: string;
  leaseDurationMs: number;
  transport: WorkerTransport;
  codec?: PayloadCodec;
  externalAbortSignal?: AbortSignal;
}

export async function executeActivityTask(opts: ExecuteActivityOptions): Promise<void> {
  const codec = opts.codec ?? defaultPayloadCodec;
  const { task, activity, transport } = opts;

  // Defensive client-side shadow isolation check
  if (task.queueMode !== opts.workerQueueMode) {
    await transport.releaseTask(task.id, { fenceToken: task.fenceToken });
    return;
  }

  let leaseLostOrCancelled = false;
  let externalAborted = false;
  let executionTimedOut = false;

  const controller = new AbortController();
  const onExternalAbort = () => {
    externalAborted = true;
    controller.abort(opts.externalAbortSignal?.reason);
  };
  if (opts.externalAbortSignal) {
    if (opts.externalAbortSignal.aborted) {
      externalAborted = true;
      controller.abort(opts.externalAbortSignal.reason);
    } else {
      opts.externalAbortSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let lastHeartbeatAt = Date.now();
  const minHeartbeatGapMs = Math.max(250, Math.floor(opts.leaseDurationMs * 0.5));

  const sendHeartbeat = async (progress?: unknown, force = false): Promise<void> => {
    const now = Date.now();
    if (!force && progress === undefined && now - lastHeartbeatAt < minHeartbeatGapMs) {
      return;
    }
    lastHeartbeatAt = now;
    const res = await transport.heartbeatTask(task.id, {
      fenceToken: task.fenceToken,
      leaseDurationMs: opts.leaseDurationMs,
      ...(progress !== undefined ? { progress } : {}),
    });
    if (res.status === 409 || res.status === 403 || res.body?.cancelled === true) {
      leaseLostOrCancelled = true;
      controller.abort(
        new Error(res.body?.cancelled ? "Activity cancelled" : `Lease lost (${res.status})`),
      );
    }
  };

  // Throttled automatic heartbeat timer (> 50% of leaseDurationMs)
  const hbInterval = setInterval(() => {
    void sendHeartbeat(undefined, true).catch(() => {
      // Transient network errors will be retried on next tick; lease reaper handles hard drops
    });
  }, Math.max(500, Math.floor(opts.leaseDurationMs * 0.55)));
  hbInterval.unref?.();

  // Optional activity execution deadline: only enforced when explicitly configured on the call or
  // activity definition so long-running heartbeating activities stay alive indefinitely by default.
  const executionTimeoutMs = task.timeoutMs ?? activity.timeoutMs;
  let execDeadlineTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    // Shadow execution: resolve mock or fail closed unless allowInShadow === true
    if (task.isShadow) {
      const mock = findShadowMock(task);
      if (mock) {
        if (mock.error !== undefined) {
          throw new NonRetryableError(`Mocked shadow failure: ${mock.error}`);
        }
        await transport.completeTask(task.id, {
          taskType: "ACTIVITY",
          fenceToken: task.fenceToken,
          workerBuildId: opts.workerBuildId,
          output: codec.encode(mock.output ?? null),
          traceContext: injectTraceContext(),
        });
        return;
      }
      if (!activity.allowInShadow) {
        throw new UnmockedShadowActivityError(activity.name);
      }
    }

    const decodedInput = codec.decode(task.payload);
    const validatedInput = await validateStandardSchema(
      activity.input,
      decodedInput,
      `activity:${activity.name}`,
    );

    const actCtx: ActivityContext = {
      idempotencyKey: `${task.runId}:${task.scheduledSeq ?? 0}`,
      attempt: task.attempt,
      runId: task.runId,
      scheduledSeq: task.scheduledSeq ?? 0,
      signal: controller.signal,
      heartbeat: (progress?: unknown) => sendHeartbeat(progress, progress !== undefined),
    };

    const runPromise = Promise.resolve().then(() => activity.run(actCtx, validatedInput as never));
    // Prevent unhandled rejection if the activity rejects after the deadline timer already fired
    runPromise.catch(() => {});

    let rawOutput: unknown;
    if (executionTimeoutMs !== undefined) {
      try {
        rawOutput = await Promise.race([
          runPromise,
          new Promise<never>((_resolve, reject) => {
            execDeadlineTimer = setTimeout(() => {
              executionTimedOut = true;
              const timeoutErr = new ActivityTimeoutError(activity.name, executionTimeoutMs);
              controller.abort(timeoutErr);
              reject(timeoutErr);
            }, executionTimeoutMs);
            execDeadlineTimer.unref?.();
          }),
        ]);
      } finally {
        if (execDeadlineTimer) {
          clearTimeout(execDeadlineTimer);
          execDeadlineTimer = null;
        }
      }
    } else {
      rawOutput = await runPromise;
    }
    const validatedOutput = activity.output
      ? await validateStandardSchema(activity.output, rawOutput, `activity-output:${activity.name}`)
      : rawOutput;

    if (leaseLostOrCancelled || executionTimedOut || controller.signal.aborted) {
      return;
    }

    await transport.completeTask(task.id, {
      taskType: "ACTIVITY",
      fenceToken: task.fenceToken,
      workerBuildId: opts.workerBuildId,
      output: codec.encode(validatedOutput),
      traceContext: injectTraceContext(),
    });
  } catch (err) {
    if (leaseLostOrCancelled || (externalAborted && !executionTimedOut)) {
      // Lease was lost/canceled or worker drain timeout fired; let lease reaper handle cleanly without burning an attempt
      return;
    }
    const { envelope, retryable } = normalizeActivityError(err);
    await transport.failTask(task.id, {
      fenceToken: task.fenceToken,
      workerBuildId: opts.workerBuildId,
      error: envelope,
      retryable,
    });
  } finally {
    clearInterval(hbInterval);
    if (execDeadlineTimer) clearTimeout(execDeadlineTimer);
    opts.externalAbortSignal?.removeEventListener("abort", onExternalAbort);
  }
}
