import { randomUUID } from "node:crypto";
import type { FastifyRateLimitStore, FastifyRateLimitStoreCtor } from "@fastify/rate-limit";
import type { RedisCoordinator } from "./redis.js";

const MAX_MEMORY_RATE_KEYS = 10_000;

interface MemoryWindowEntry {
  windowMs: number;
  timestamps: number[];
}

/**
 * Sliding-window rate limiter backed by Redis ZSETs (atomic Lua check-and-increment)
 * with automatic bounded in-memory fallback whenever Redis is unconfigured or degraded.
 */
export class SlidingWindowRateLimiter {
  private readonly redis: RedisCoordinator | undefined;
  private readonly maxMemoryKeys: number;
  private readonly memorySlidingWindows = new Map<string, MemoryWindowEntry>();

  constructor(redis?: RedisCoordinator, maxMemoryKeys = MAX_MEMORY_RATE_KEYS) {
    this.redis = redis;
    this.maxMemoryKeys = Math.max(1, maxMemoryKeys);
  }

  async increment(
    key: string,
    windowMs: number,
    max?: number,
  ): Promise<{ current: number; ttl: number }> {
    const now = Date.now();
    const member = `${now}:${randomUUID()}`;
    const effectiveMax = typeof max === "number" && max > 0 ? max : 0;
    const redisRes = await this.redis?.incrementSlidingWindow(
      key,
      member,
      now,
      windowMs,
      effectiveMax,
    );
    if (redisRes) {
      return { current: redisRes.count, ttl: redisRes.ttlMs };
    }

    if (
      this.memorySlidingWindows.size >= this.maxMemoryKeys &&
      !this.memorySlidingWindows.has(key)
    ) {
      for (const [k, entry] of this.memorySlidingWindows.entries()) {
        const entryCutoff = now - entry.windowMs;
        const fresh = entry.timestamps.filter((t) => t > entryCutoff);
        if (fresh.length === 0) {
          this.memorySlidingWindows.delete(k);
        } else {
          this.memorySlidingWindows.set(k, { windowMs: entry.windowMs, timestamps: fresh });
        }
        if (this.memorySlidingWindows.size < this.maxMemoryKeys) break;
      }
      if (this.memorySlidingWindows.size >= this.maxMemoryKeys) {
        const oldestKey = this.memorySlidingWindows.keys().next().value;
        if (oldestKey !== undefined) this.memorySlidingWindows.delete(oldestKey);
      }
    }

    const cutoff = now - windowMs;
    const existing = this.memorySlidingWindows.get(key)?.timestamps ?? [];
    const active = existing.filter((t) => t > cutoff);

    // Cap per-key timestamps at `effectiveMax` so rejected 429 floods cannot grow memory or CPU O(N^2)
    let current: number;
    if (effectiveMax > 0 && active.length >= effectiveMax) {
      current = active.length + 1;
    } else {
      active.push(now);
      current = active.length;
    }

    if (active.length === 0) {
      this.memorySlidingWindows.delete(key);
    } else {
      this.memorySlidingWindows.set(key, { windowMs, timestamps: active });
    }

    const oldest = active[0] ?? now;
    return {
      current,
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
      max?: number,
    ): void {
      const effectiveWindow =
        typeof timeWindow === "number" && timeWindow > 0 ? timeWindow : this.routeTimeWindowMs;
      limiter
        .increment(key, effectiveWindow, max)
        .then((res) => callback(null, res))
        .catch((err: unknown) => callback(err instanceof Error ? err : new Error(String(err))));
    }

    child(routeOptions: Parameters<FastifyRateLimitStore["child"]>[0]): FastifyRateLimitStore {
      // @fastify/rate-limit v11 passes mergedRateLimitParams ({ timeWindow, ... }) directly,
      // while older shapes nest it under routeOptions.config.rateLimit.
      const directWindow = (routeOptions as unknown as { timeWindow?: unknown }).timeWindow;
      const rlCfg = routeOptions.config?.rateLimit;
      const cfgWindow = rlCfg && typeof rlCfg === "object" ? rlCfg.timeWindow : undefined;
      const childWindow =
        typeof directWindow === "number"
          ? directWindow
          : typeof cfgWindow === "number"
            ? cfgWindow
            : this.routeTimeWindowMs;
      return new ChronographRateLimitStore({ timeWindow: childWindow });
    }
  };
}
