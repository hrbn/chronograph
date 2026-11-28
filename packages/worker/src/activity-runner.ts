import {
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

function parseInvocationIndex(commandId: string | null): number {
  if (!commandId) return 0;
  const match = /\/act:(\d+):/.exec(commandId);
  return match ? Number(match[1]) : 0;
}

function findShadowMock(task: ClaimedTask): ActivityMockSpec | null {
  if (!task.activityName) return null;
  const entry = task.mockOverrides[task.activityName];
  if (!entry) return null;
  const idx = parseInvocationIndex(task.commandId);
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

    const rawOutput = await activity.run(actCtx, validatedInput as never);
    const validatedOutput = activity.output
      ? await validateStandardSchema(activity.output, rawOutput, `activity-output:${activity.name}`)
      : rawOutput;

    if (controller.signal.aborted) {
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
    if (controller.signal.aborted && !opts.externalAbortSignal?.aborted) {
      // Lease was already lost or cancelled; do not emit spurious fail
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
    opts.externalAbortSignal?.removeEventListener("abort", onExternalAbort);
  }
}
