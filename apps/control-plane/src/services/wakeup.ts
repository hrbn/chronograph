import type { WakeupHint } from "@chronograph/db";
import type { QueueMode, TaskType } from "@chronograph/protocol";
import type { RedisCoordinator } from "./redis.js";

export interface WakeupKey {
  tenantId: string;
  queueName: string;
  queueMode: QueueMode;
  taskType: TaskType;
}

export interface WakeupBus {
  publish(hints: WakeupHint[]): void;
  publishRunEvent(runId: string, maxSeq: number): void;
  subscribeRunEvents(runId: string, listener: (seq: number) => void): () => void;
  subscribeRunEventsReady(runId: string, listener: (seq: number) => void): Promise<() => void>;
  publishTenantRunUpdate(tenantId: string, runId: string): void;
  subscribeTenantRuns(tenantId: string, listener: (runId: string) => void): () => void;
  subscribeTenantRunsReady(tenantId: string, listener: (runId: string) => void): Promise<() => void>;
  waitFor(key: WakeupKey, timeoutMs: number): Promise<void>;
  isRedisDegraded(): boolean;
}

function encodeQueueChannel(tenantId: string, queueName: string): string {
  return `queue:${tenantId}:${encodeURIComponent(queueName)}`;
}

export function createWakeupBus(redis?: RedisCoordinator): WakeupBus {
  return {
    publish(hints) {
      for (const h of hints) {
        const channel = encodeQueueChannel(h.tenantId, h.queueName);
        const msg = `${h.queueMode}:${h.taskType}`;
        redis?.publish(channel, msg);
        if (h.runId) {
          redis?.publish(`tenant-runs:${h.tenantId}`, h.runId);
        }
      }
    },

    publishRunEvent(runId, maxSeq) {
      redis?.publish(`run:${runId}`, String(maxSeq));
    },

    subscribeRunEvents(runId, listener) {
      if (!redis) return () => {};
      return redis.subscribe(`run:${runId}`, (msg) => {
        const parsed = Number(msg);
        listener(Number.isFinite(parsed) ? parsed : 0);
      });
    },

    subscribeRunEventsReady(runId, listener) {
      if (!redis) return Promise.resolve(() => {});
      return redis.subscribeReady(`run:${runId}`, (msg) => {
        const parsed = Number(msg);
        listener(Number.isFinite(parsed) ? parsed : 0);
      });
    },

    publishTenantRunUpdate(tenantId, runId) {
      redis?.publish(`tenant-runs:${tenantId}`, runId);
    },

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

    waitFor(key, timeoutMs) {
      if (timeoutMs <= 0) return Promise.resolve();
      const channel = encodeQueueChannel(key.tenantId, key.queueName);
      const expectedPayload = `${key.queueMode}:${key.taskType}`;

      // When Redis is degraded, cap wait at 1s so worker long-poll falls back to 1s DB polling
      const effectiveWaitMs = redis?.isDegraded() ? Math.min(timeoutMs, 1_000) : timeoutMs;

      return new Promise((resolve) => {
        let settled = false;
        let unsub: (() => void) | null = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsub?.();
          resolve();
        };
        const timer = setTimeout(finish, effectiveWaitMs);
        timer.unref?.();

        if (redis) {
          unsub = redis.subscribe(channel, (msg) => {
            if (msg === expectedPayload) {
              finish();
            }
          });
        }
      });
    },

    isRedisDegraded() {
      return redis?.isDegraded() ?? false;
    },
  };
}
