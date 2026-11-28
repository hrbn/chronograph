import {
  ActivityTimeoutError,
  ChronographError,
  defaultPayloadCodec,
  NonRetryableError,
  UnmockedShadowActivityError,
  type ActivityMockSpec,
  type ClaimedTask,
  type PayloadCodec,
  type QueueMode,
  type SerializedErrorEnvelope,
} from "@chronograph/protocol";
import { injectTraceContext } from "@chronograph/protocol/telemetry";
import {
  validateStandardSchema,
  type ActivityContext,
  type AnyActivityDefinition,
} from "@chronograph/sdk";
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
  if (err instanceof ChronographError) {
    return { envelope: err.toEnvelope(), retryable: err.retryable };
  }
  if (err instanceof Error) {
    return {
      envelope: {
        name: err.name,
        message: err.message,
        code: "ACTIVITY_ERROR",
        retryable: true,
        ...(err.stack !== undefined ? { stack: err.stack } : {}),
      },
      retryable: true,
    };
  }
  return {
    envelope: {
      name: "Error",
      message: String(err),
      code: "ACTIVITY_ERROR",
      retryable: true,
    },
    retryable: true,
  };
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

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(opts.externalAbortSignal?.reason);
  if (opts.externalAbortSignal) {
    if (opts.externalAbortSignal.aborted) {
      controller.abort(opts.externalAbortSignal.reason);
    } else {
      opts.externalAbortSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let leaseLostOrCancelled = false;
  let executionTimedOut = false;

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
    if (res.status === 409 || !res.body?.ok || res.body.cancelled) {
      leaseLostOrCancelled = true;
      controller.abort(new Error(res.body?.cancelled ? "Activity cancelled" : "Lease lost (409)"));
    }
  };

  // Throttled automatic heartbeat timer (> 50% of leaseDurationMs)
  const hbInterval = setInterval(() => {
    void sendHeartbeat(undefined, true).catch(() => {
      // Transient network errors will be retried on next tick; lease reaper handles hard drops
    });
  }, Math.max(500, Math.floor(opts.leaseDurationMs * 0.55)));
  hbInterval.unref?.();

  // Independent activity execution deadline (prevents hanging activities from renewing leases forever)
  const executionTimeoutMs = task.timeoutMs ?? activity.timeoutMs ?? 30_000;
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

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      execDeadlineTimer = setTimeout(() => {
        executionTimedOut = true;
        const timeoutErr = new ActivityTimeoutError(activity.name, executionTimeoutMs);
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, executionTimeoutMs);
      execDeadlineTimer.unref?.();
    });

    const runPromise = Promise.resolve().then(() => activity.run(actCtx, validatedInput as never));
    // Prevent unhandled rejection if the activity rejects after the deadline timer already fired
    runPromise.catch(() => {});

    const rawOutput = await Promise.race([runPromise, timeoutPromise]);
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
    if (leaseLostOrCancelled && !executionTimedOut) {
      // Lease was already lost or explicitly canceled; do not emit spurious fail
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
