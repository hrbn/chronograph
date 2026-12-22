import type { WakeupHint } from "@chronograph/db";
import type { RedisCoordinator } from "./redis.js";

export interface WakeupBus {
  publish(hints: WakeupHint[]): void;
  publishRunEvent(runId: string, maxSeq: number): void;
  subscribeRunEvents(runId: string, listener: (seq: number) => void): () => void;
  waitFor(key: string, timeoutMs: number): Promise<void>;
  isRedisDegraded(): boolean;
}

export function createWakeupBus(redis?: RedisCoordinator): WakeupBus {
  return {
    publish(hints) {
      for (const h of hints) {
        const channel = `queue:${h.tenantId}:${h.queueName}`;
        const msg = `${h.queueMode}:${h.taskType}`;
        redis?.publish(channel, msg);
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

    waitFor(key, timeoutMs) {
      if (timeoutMs <= 0) return Promise.resolve();
      // key format: `${tenantId}:${queueName}:${queueMode}:${taskType}`
      const parts = key.split(":");
      const tenantId = parts[0] ?? "";
      const queueName = parts[1] ?? "";
      const expectedPayload = `${parts[2] ?? ""}:${parts[3] ?? ""}`;
      const channel = `queue:${tenantId}:${queueName}`;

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
