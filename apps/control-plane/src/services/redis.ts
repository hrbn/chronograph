import { EventEmitter } from "node:events";
import { Redis } from "ioredis";
import type { ChronographMetrics } from "@chronograph/protocol/telemetry";

export interface RedisCoordinatorOptions {
  redisUrl?: string;
  metrics: ChronographMetrics;
  onError?: (err: unknown) => void;
}

interface MemoryRateBucket {
  count: number;
  resetAt: number;
}

export class RedisCoordinator {
  private readonly pub: Redis | null;
  private readonly sub: Redis | null;
  private readonly metrics: ChronographMetrics;
  private readonly localEmitter = new EventEmitter();
  private readonly channelRefCounts = new Map<string, number>();
  private readonly memoryRateBuckets = new Map<string, MemoryRateBucket>();
  private pubReady = false;
  private subReady = false;
  private closed = false;

  constructor(opts: RedisCoordinatorOptions) {
    this.metrics = opts.metrics;
    this.localEmitter.setMaxListeners(2_000);

    if (!opts.redisUrl) {
      this.pub = null;
      this.sub = null;
      this.metrics.redisDegraded.set(0);
      return;
    }

    const commonOpts = {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2_000,
      retryStrategy: (attempt: number) => (this.closed ? null : Math.min(attempt * 200, 3_000)),
    };

    this.pub = new Redis(opts.redisUrl, commonOpts);
    this.sub = new Redis(opts.redisUrl, commonOpts);

    const updateGauge = () => {
      const degraded = this.isDegraded();
      this.metrics.redisDegraded.set(degraded ? 1 : 0);
    };

    this.pub.on("ready", () => {
      this.pubReady = true;
      updateGauge();
    });
    this.pub.on("error", (err) => {
      this.pubReady = false;
      updateGauge();
      opts.onError?.(err);
    });
    this.pub.on("close", () => {
      this.pubReady = false;
      updateGauge();
    });
    this.pub.on("end", () => {
      this.pubReady = false;
      updateGauge();
    });

    this.sub.on("ready", () => {
      this.subReady = true;
      updateGauge();
      // Re-subscribe all active channels on reconnect
      for (const ch of this.channelRefCounts.keys()) {
        void this.sub?.subscribe(ch).catch(() => {});
      }
    });
    this.sub.on("error", (err) => {
      this.subReady = false;
      updateGauge();
      opts.onError?.(err);
    });
    this.sub.on("close", () => {
      this.subReady = false;
      updateGauge();
    });
    this.sub.on("end", () => {
      this.subReady = false;
      updateGauge();
    });

    this.sub.on("message", (channel, message) => {
      this.localEmitter.emit(channel, message);
    });

    this.metrics.redisDegraded.set(1);
  }

  async connect(): Promise<void> {
    if (!this.pub || !this.sub) return;
    await Promise.allSettled([this.pub.connect(), this.sub.connect()]);
    this.metrics.redisDegraded.set(this.isDegraded() ? 1 : 0);
  }

  isConfigured(): boolean {
    return this.pub !== null;
  }

  isDegraded(): boolean {
    if (!this.pub || !this.sub) return false;
    return !this.pubReady || !this.subReady;
  }

  publish(channel: string, message: string): void {
    // Always notify in-process listeners immediately; fan out to Redis if healthy
    this.localEmitter.emit(channel, message);
    if (this.pub && this.pubReady) {
      void this.pub.publish(channel, message).catch(() => {
        this.pubReady = false;
        this.metrics.redisDegraded.set(1);
      });
    }
  }

  subscribe(channel: string, listener: (message: string) => void): () => void {
    this.localEmitter.on(channel, listener);
    const prev = this.channelRefCounts.get(channel) ?? 0;
    this.channelRefCounts.set(channel, prev + 1);
    if (prev === 0 && this.sub && this.subReady) {
      void this.sub.subscribe(channel).catch(() => {});
    }
    return () => {
      this.localEmitter.off(channel, listener);
      const cur = (this.channelRefCounts.get(channel) ?? 1) - 1;
      if (cur <= 0) {
        this.channelRefCounts.delete(channel);
        if (this.sub && this.subReady) {
          void this.sub.unsubscribe(channel).catch(() => {});
        }
      } else {
        this.channelRefCounts.set(channel, cur);
      }
    };
  }

  async checkRateLimit(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<{ allowed: boolean; remaining: number; resetMs: number }> {
    if (this.pub && this.pubReady) {
      try {
        const redisKey = `rl:${key}`;
        const count = await this.pub.incr(redisKey);
        if (count === 1) {
          await this.pub.pexpire(redisKey, windowMs);
        }
        const ttl = await this.pub.pttl(redisKey);
        return {
          allowed: count <= limit,
          remaining: Math.max(0, limit - count),
          resetMs: ttl > 0 ? ttl : windowMs,
        };
      } catch {
        this.pubReady = false;
        this.metrics.redisDegraded.set(1);
        // Fall through to in-memory fallback
      }
    }

    const now = Date.now();
    const existing = this.memoryRateBuckets.get(key);
    if (!existing || existing.resetAt <= now) {
      this.memoryRateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, remaining: Math.max(0, limit - 1), resetMs: windowMs };
    }
    existing.count += 1;
    return {
      allowed: existing.count <= limit,
      remaining: Math.max(0, limit - existing.count),
      resetMs: Math.max(0, existing.resetAt - now),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const ops: Array<Promise<unknown>> = [];
    if (this.pub) ops.push(this.pub.quit().catch(() => this.pub?.disconnect()));
    if (this.sub) ops.push(this.sub.quit().catch(() => this.sub?.disconnect()));
    await Promise.allSettled(ops);
  }
}
