import { EventEmitter } from "node:events";
import { Redis } from "ioredis";
import type { ChronographMetrics } from "@chronograph/protocol/telemetry";

export interface RedisCoordinatorOptions {
  redisUrl?: string;
  metrics: ChronographMetrics;
  onError?: (err: unknown) => void;
}

export class RedisCoordinator {
  private readonly pub: Redis | null;
  private readonly sub: Redis | null;
  private readonly metrics: ChronographMetrics;
  private readonly localEmitter = new EventEmitter();
  private readonly channelRefCounts = new Map<string, number>();
  private readonly pendingSubscribes = new Map<string, Promise<void>>();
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
    this.localEmitter.emit(channel, message);
    if (this.pub && this.pubReady) {
      void this.pub.publish(channel, message).catch(() => {
        this.pubReady = false;
        this.metrics.redisDegraded.set(1);
      });
    }
  }

  subscribe(channel: string, listener: (message: string) => void): () => void {
    const { unsubscribe } = this.subscribeInternal(channel, listener);
    return unsubscribe;
  }

  /**
   * Registers the listener and awaits Redis SUBSCRIBE acknowledgment before resolving,
   * closing the subscribe-before-catch-up race window for lossless SSE streams.
   */
  async subscribeReady(channel: string, listener: (message: string) => void): Promise<() => void> {
    const { unsubscribe, ready } = this.subscribeInternal(channel, listener);
    await ready;
    return unsubscribe;
  }

  private subscribeInternal(
    channel: string,
    listener: (message: string) => void,
  ): { unsubscribe: () => void; ready: Promise<void> } {
    this.localEmitter.on(channel, listener);
    const prev = this.channelRefCounts.get(channel) ?? 0;
    this.channelRefCounts.set(channel, prev + 1);

    let ready: Promise<void> = Promise.resolve();
    if (this.sub && this.subReady) {
      if (prev === 0) {
        const subPromise = this.sub
          .subscribe(channel)
          .then(() => {})
          .catch(() => {
            this.subReady = false;
            this.metrics.redisDegraded.set(1);
          })
          .finally(() => {
            if (this.pendingSubscribes.get(channel) === subPromise) {
              this.pendingSubscribes.delete(channel);
            }
          });
        this.pendingSubscribes.set(channel, subPromise);
        ready = subPromise;
      } else {
        ready = this.pendingSubscribes.get(channel) ?? Promise.resolve();
      }
    }

    const unsubscribe = () => {
      this.localEmitter.off(channel, listener);
      const cur = (this.channelRefCounts.get(channel) ?? 1) - 1;
      if (cur <= 0) {
        this.channelRefCounts.delete(channel);
        this.pendingSubscribes.delete(channel);
        if (this.sub && this.subReady) {
          void this.sub.unsubscribe(channel).catch(() => {});
        }
      } else {
        this.channelRefCounts.set(channel, cur);
      }
    };
    return { unsubscribe, ready };
  }

  /**
   * Executes a single atomic Redis ZSET sliding-window increment when Redis is healthy.
   * Returns `null` if Redis is unconfigured or unavailable so the caller can fall back locally.
   */
  async incrementSlidingWindow(
    key: string,
    member: string,
    nowMs: number,
    windowMs: number,
  ): Promise<{ count: number; ttlMs: number } | null> {
    if (!this.pub || !this.pubReady) return null;
    try {
      const cutoff = nowMs - windowMs;
      const redisKey = `rl:sw:${key}`;
      const results = await this.pub
        .multi()
        .zremrangebyscore(redisKey, "-inf", cutoff)
        .zadd(redisKey, nowMs, member)
        .zcard(redisKey)
        .pexpire(redisKey, windowMs)
        .exec();
      const count = Number(results?.[2]?.[1] ?? 1);
      return { count, ttlMs: windowMs };
    } catch {
      this.pubReady = false;
      this.metrics.redisDegraded.set(1);
      return null;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const ops: Array<Promise<unknown>> = [];
    if (this.pub) ops.push(this.pub.quit().catch(() => this.pub?.disconnect()));
    if (this.sub) ops.push(this.sub.quit().catch(() => this.sub?.disconnect()));
    await Promise.allSettled(ops);
  }
}
