import type { WakeupHint } from "@chronograph/db";
import { UNKNOWN_SEQ, type QueueMode, type TaskType } from "@chronograph/protocol";
import type { RedisCoordinator } from "./redis.js";

export interface WakeupKey {
  tenantId: string;
  queueName: string;
  queueMode: QueueMode;
  taskType: TaskType;
}

export interface PreparedWakeupWait {
  wait(timeoutMs: number): Promise<void>;
  cancel(): void;
}

export interface WakeupBus {
  publish(hints: WakeupHint[]): void;
  publishRunEvent(runId: string, maxSeq: number): void;
  notifyRunCommitted(opts: {
    tenantId: string;
    runId?: string;
    lastSeq?: number;
    wakeups?: WakeupHint[];
  }): void;
  subscribeRunEvents(runId: string, listener: (seq: number) => void): () => void;
  subscribeRunEventsReady(runId: string, listener: (seq: number) => void): Promise<() => void>;
  publishTenantRunUpdate(tenantId: string, runId: string): void;
  subscribeTenantRuns(tenantId: string, listener: (runId: string) => void): () => void;
  subscribeTenantRunsReady(tenantId: string, listener: (runId: string) => void): Promise<() => void>;
  prepareWait(key: WakeupKey): Promise<PreparedWakeupWait>;
  waitFor(key: WakeupKey, timeoutMs: number): Promise<void>;
  isRedisDegraded(): boolean;
}

function encodeQueueChannel(tenantId: string, queueName: string): string {
  return `queue:${tenantId}:${encodeURIComponent(queueName)}`;
}

export function createWakeupBus(redis?: RedisCoordinator): WakeupBus {
  const publish = (hints: WakeupHint[]): void => {
    const notifiedTenantRuns = new Set<string>();
    for (const h of hints) {
      const channel = encodeQueueChannel(h.tenantId, h.queueName);
      const msg = `${h.queueMode}:${h.taskType}`;
      redis?.publish(channel, msg);
      if (h.runId) {
        const key = `${h.tenantId}:${h.runId}`;
        if (!notifiedTenantRuns.has(key)) {
          notifiedTenantRuns.add(key);
          redis?.publish(`tenant-runs:${h.tenantId}`, h.runId);
        }
      }
    }
  };

  const publishRunEvent = (runId: string, maxSeq: number): void => {
    redis?.publish(`run:${runId}`, String(maxSeq));
  };

  const publishTenantRunUpdate = (tenantId: string, runId: string): void => {
    redis?.publish(`tenant-runs:${tenantId}`, runId);
  };

  const prepareWait = async (key: WakeupKey): Promise<PreparedWakeupWait> => {
    const channel = encodeQueueChannel(key.tenantId, key.queueName);
    const expectedPayload = `${key.queueMode}:${key.taskType}`;
    let triggered = false;
    let wakeResolve: (() => void) | null = null;

    const onMessage = (msg: string) => {
      if (msg === expectedPayload) {
        triggered = true;
        if (wakeResolve) {
          const fn = wakeResolve;
          wakeResolve = null;
          fn();
        }
      }
    };

    const unsub = redis ? await redis.subscribeReady(channel, onMessage) : () => {};
    let closed = false;
    const cancel = () => {
      if (closed) return;
      closed = true;
      unsub();
    };

    return {
      cancel,
      wait(timeoutMs: number): Promise<void> {
        if (closed || triggered || timeoutMs <= 0) {
          triggered = false;
          return Promise.resolve();
        }
        // When Redis is degraded, cap wait at 1s so worker long-poll falls back to 1s DB polling
        const effectiveWaitMs = redis?.isDegraded() ? Math.min(timeoutMs, 1_000) : timeoutMs;
        return new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            triggered = false;
            wakeResolve = null;
            clearTimeout(timer);
            resolve();
          };
          wakeResolve = finish;
          const timer = setTimeout(finish, effectiveWaitMs);
          timer.unref?.();
        });
      },
    };
  };

  return {
    publish,
    publishRunEvent,

    notifyRunCommitted(opts) {
      const wakeups = opts.wakeups ?? [];
      const alreadyNotifiedRun =
        opts.runId !== undefined &&
        wakeups.some((w) => w.tenantId === opts.tenantId && w.runId === opts.runId);
      if (wakeups.length > 0) {
        publish(wakeups);
      }
      if (opts.runId) {
        publishRunEvent(opts.runId, opts.lastSeq ?? UNKNOWN_SEQ);
        if (!alreadyNotifiedRun) {
          publishTenantRunUpdate(opts.tenantId, opts.runId);
        }
      }
    },

    subscribeRunEvents(runId, listener) {
      if (!redis) return () => {};
      return redis.subscribe(`run:${runId}`, (msg) => {
        const parsed = Number(msg);
        listener(Number.isFinite(parsed) ? parsed : UNKNOWN_SEQ);
      });
    },

    subscribeRunEventsReady(runId, listener) {
      if (!redis) return Promise.resolve(() => {});
      return redis.subscribeReady(`run:${runId}`, (msg) => {
        const parsed = Number(msg);
        listener(Number.isFinite(parsed) ? parsed : UNKNOWN_SEQ);
      });
    },

    publishTenantRunUpdate,

    subscribeTenantRuns(tenantId, listener) {
      if (!redis) return () => {};
      return redis.subscribe(`tenant-runs:${tenantId}`, (msg) => {
        listener(msg);
      });
    },

    subscribeTenantRunsReady(tenantId, listener) {
      if (!redis) return Promise.resolve(() => {});
      return redis.subscribeReady(`tenant-runs:${tenantId}`, (msg) => {
        listener(msg);
      });
    },

    prepareWait,

    async waitFor(key, timeoutMs) {
      const prepared = await prepareWait(key);
      try {
        await prepared.wait(timeoutMs);
      } finally {
        prepared.cancel();
      }
    },

    isRedisDegraded() {
      return redis?.isDegraded() ?? false;
    },
  };
}
