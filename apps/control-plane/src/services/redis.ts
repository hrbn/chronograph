import { EventEmitter } from "node:events";
import { Redis } from "ioredis";
import type { ChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";

const SLIDING_WINDOW_LUA = `
  local key = KEYS[1]
  local now = tonumber(ARGV[1])
  local windowMs = tonumber(ARGV[2])
  local member = ARGV[3]
  local max = tonumber(ARGV[4])
  local cutoff = now - windowMs
  redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
  local count = redis.call('ZCARD', key)
  local current
  if max > 0 and count >= max then
    current = count + 1
  else
    redis.call('ZADD', key, now, member)
    redis.call('PEXPIRE', key, windowMs)
    current = count + 1
  end
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local ttlMs = windowMs
  if oldest and oldest[2] then
    local oldestScore = tonumber(oldest[2])
    if oldestScore then
      ttlMs = math.max(1, (oldestScore + windowMs) - now)
    end
  end
  return { current, ttlMs }
`;

type RateLimitRedis = Redis & {
  chronographSlidingWindow(
    key: string,
    nowMs: string,
    windowMs: string,
    member: string,
    max: string,
  ): Promise<unknown>;
};

export interface RedisCoordinatorOptions {
  redisUrl?: string;
  metrics: ChronographMetrics;
  onError?: (err: unknown) => void;
}

export class RedisCoordinator {
  private readonly pub: RateLimitRedis | null;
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

    this.pub = new Redis(opts.redisUrl, commonOpts) as RateLimitRedis;
    this.pub.defineCommand("chronographSlidingWindow", {
      numberOfKeys: 1,
      lua: SLIDING_WINDOW_LUA,
    });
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
   * Executes an atomic Redis ZSET sliding-window check-and-increment via Lua when Redis is healthy.
   * When `max > 0` and the window is already full, avoids adding rejected entries or extending PEXPIRE,
   * returning `max + 1` and exact TTL until the oldest entry expires.
   * Returns `null` if Redis is unconfigured or unavailable so the caller can fall back locally.
   */
  async incrementSlidingWindow(
    key: string,
    member: string,
    nowMs: number,
    windowMs: number,
    max = 0,
  ): Promise<{ count: number; ttlMs: number } | null> {
    if (!this.pub || !this.pubReady) return null;
    try {
      const redisKey = `rl:sw:${key}`;
      const raw = await this.pub.chronographSlidingWindow(
        redisKey,
        String(nowMs),
        String(windowMs),
        member,
        String(max),
      );
      if (!Array.isArray(raw) || raw.length < 2) {
        throw new Error("Unexpected Redis rate-limit Lua response");
      }
      const count = Number(raw[0]);
      const ttlMs = Number(raw[1]);
      if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) {
        throw new Error("Non-numeric Redis rate-limit Lua response");
      }
      return { count, ttlMs: Math.max(1, ttlMs) };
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
