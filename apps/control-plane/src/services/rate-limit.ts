import { randomUUID } from "node:crypto";
import type { FastifyRateLimitStore, FastifyRateLimitStoreCtor } from "@fastify/rate-limit";
import type { RedisCoordinator } from "./redis.js";

const MAX_MEMORY_RATE_KEYS = 10_000;

/**
 * Sliding-window rate limiter backed by Redis ZSETs with automatic bounded
 * in-memory fallback whenever Redis is unconfigured or degraded.
 */
export class SlidingWindowRateLimiter {
  private readonly redis: RedisCoordinator | undefined;
  private readonly memorySlidingWindows = new Map<string, number[]>();

  constructor(redis?: RedisCoordinator) {
    this.redis = redis;
  }

  async increment(key: string, windowMs: number): Promise<{ current: number; ttl: number }> {
    const now = Date.now();
    const member = `${now}:${randomUUID()}`;
    const redisRes = await this.redis?.incrementSlidingWindow(key, member, now, windowMs);
    if (redisRes) {
      return { current: redisRes.count, ttl: redisRes.ttlMs };
    }

    const cutoff = now - windowMs;
    if (this.memorySlidingWindows.size >= MAX_MEMORY_RATE_KEYS && !this.memorySlidingWindows.has(key)) {
      for (const [k, timestamps] of this.memorySlidingWindows.entries()) {
        const fresh = timestamps.filter((t) => t > cutoff);
        if (fresh.length === 0) {
          this.memorySlidingWindows.delete(k);
        } else {
          this.memorySlidingWindows.set(k, fresh);
        }
        if (this.memorySlidingWindows.size < MAX_MEMORY_RATE_KEYS) break;
      }
      if (this.memorySlidingWindows.size >= MAX_MEMORY_RATE_KEYS) {
        const oldestKey = this.memorySlidingWindows.keys().next().value;
        if (oldestKey !== undefined) this.memorySlidingWindows.delete(oldestKey);
      }
    }

    const existing = this.memorySlidingWindows.get(key) ?? [];
    const active = existing.filter((t) => t > cutoff);
    active.push(now);
    this.memorySlidingWindows.set(key, active);

    const oldest = active[0] ?? now;
    return {
      current: active.length,
      ttl: Math.max(1, oldest + windowMs - now),
    };
  }
}

/**
 * Builds a `@fastify/rate-limit` custom store backed by SlidingWindowRateLimiter.
 */
export function createFastifyRateLimitStore(
  limiter: SlidingWindowRateLimiter,
  defaultTimeWindowMs: number,
): FastifyRateLimitStoreCtor {
  return class ChronographRateLimitStore implements FastifyRateLimitStore {
    private readonly routeTimeWindowMs: number;

    constructor(opts?: { timeWindow?: number }) {
      this.routeTimeWindowMs =
        typeof opts?.timeWindow === "number" ? opts.timeWindow : defaultTimeWindowMs;
    }

    incr(
      key: string,
      callback: (error: Error | null, result?: { current: number; ttl: number }) => void,
      timeWindow?: number,
    ): void {
      const effectiveWindow =
        typeof timeWindow === "number" && timeWindow > 0 ? timeWindow : this.routeTimeWindowMs;
      limiter
        .increment(key, effectiveWindow)
        .then((res) => callback(null, res))
        .catch((err: unknown) => callback(err instanceof Error ? err : new Error(String(err))));
    }

    child(routeOptions: Parameters<FastifyRateLimitStore["child"]>[0]): FastifyRateLimitStore {
      const rlCfg = routeOptions.config?.rateLimit;
      const childWindow =
        rlCfg && typeof rlCfg === "object" && typeof rlCfg.timeWindow === "number"
          ? rlCfg.timeWindow
          : this.routeTimeWindowMs;
      return new ChronographRateLimitStore({ timeWindow: childWindow });
    }
  };
}
