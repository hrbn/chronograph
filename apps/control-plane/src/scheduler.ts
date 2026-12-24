import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { createPgPool, setDbPoolWaitObserver, type WakeupHint } from "@hrbn/chronograph-db";
import {
  createChronographMetrics,
  initOtelSdk,
  type ChronographMetrics,
} from "@hrbn/chronograph-protocol/telemetry";
import { loadSchedulerConfig, type SchedulerConfig } from "./config.js";
import { registerHealthRoutes } from "./routes/health.js";
import { LeaseReaper } from "./scheduler/lease-reaper.js";
import { SignalSweeper } from "./scheduler/signal-sweeper.js";
import { TimerSweeper } from "./scheduler/timer-sweeper.js";
import { RedisCoordinator } from "./services/redis.js";
import { createWakeupBus } from "./services/wakeup.js";

export interface SchedulerHandle {
  timerSweeper: TimerSweeper;
  leaseReaper: LeaseReaper;
  signalSweeper: SignalSweeper;
  metricsApp: FastifyInstance;
  metrics: ChronographMetrics;
  stop: () => Promise<void>;
}

export interface StartSchedulerOptions {
  config?: SchedulerConfig;
  systemPool?: pg.Pool;
  metrics?: ChronographMetrics;
  onWakeups?: (wakeups: WakeupHint[]) => void | Promise<void>;
  timerMinIdleMs?: number;
  timerMaxIdleMs?: number;
  leaseIntervalMs?: number;
  signalIntervalMs?: number;
  startHttpServer?: boolean;
}

export async function startScheduler(opts: StartSchedulerOptions = {}): Promise<SchedulerHandle> {
  const config = opts.config ?? loadSchedulerConfig();
  const systemPool = opts.systemPool ?? createPgPool(config.DATABASE_URL_SYSTEM, 10);
  const ownsPool = !opts.systemPool;
  const metrics = opts.metrics ?? createChronographMetrics();
  setDbPoolWaitObserver((seconds) => metrics.dbPoolWaitSeconds.observe(seconds));

  const redis = new RedisCoordinator({
    ...(config.REDIS_URL !== undefined ? { redisUrl: config.REDIS_URL } : {}),
    metrics,
  });
  if (redis.isConfigured()) {
    await redis.connect();
  }
  const wakeupBus = createWakeupBus(redis);
  const publishWakeups = async (wakeups: WakeupHint[]) => {
    wakeupBus.publish(wakeups);
    for (const w of wakeups) {
      if (w.runId) wakeupBus.publishRunEvent(w.runId, 0);
    }
    await opts.onWakeups?.(wakeups);
  };

  const metricsApp = Fastify({
    logger: { level: config.LOG_LEVEL },
  });

  registerHealthRoutes(metricsApp, { apiPool: systemPool, metrics });

  const onError = (scope: string) => (err: unknown) => {
    metricsApp.log.error({ err, scope }, "Scheduler sweep error");
  };

  const timerSweeper = new TimerSweeper({
    pool: systemPool,
    metrics,
    ...(opts.timerMinIdleMs !== undefined ? { minIdleMs: opts.timerMinIdleMs } : {}),
    ...(opts.timerMaxIdleMs !== undefined ? { maxIdleMs: opts.timerMaxIdleMs } : {}),
    onWakeups: publishWakeups,
    onError: onError("timer-sweeper"),
  });

  const leaseReaper = new LeaseReaper({
    pool: systemPool,
    metrics,
    ...(opts.leaseIntervalMs !== undefined ? { intervalMs: opts.leaseIntervalMs } : {}),
    onWakeups: publishWakeups,
    onError: onError("lease-reaper"),
  });

  const signalSweeper = new SignalSweeper({
    pool: systemPool,
    metrics,
    ...(opts.signalIntervalMs !== undefined ? { intervalMs: opts.signalIntervalMs } : {}),
    onWakeups: publishWakeups,
    onError: onError("signal-sweeper"),
  });

  // Periodic best-effort telemetry sampler for task_queue dead tuples and depth
  const sampleStats = async () => {
    try {
      const deadRes = await systemPool.query<{ n_dead_tup: string }>(
        `SELECT n_dead_tup::text
         FROM pg_stat_user_tables
         WHERE schemaname = 'chronograph' AND relname = 'task_queue'`,
      );
      if (deadRes.rows[0]) {
        metrics.taskQueueDeadTuples.set(Number(deadRes.rows[0].n_dead_tup));
      }
      const depthRes = await systemPool.query<{ queue_name: string; status: string; cnt: string }>(
        `SELECT queue_name, status, count(*)::text AS cnt
         FROM chronograph.task_queue
         GROUP BY queue_name, status`,
      );
      for (const row of depthRes.rows) {
        metrics.taskQueueDepth.set(
          { queue_name: row.queue_name, status: row.status },
          Number(row.cnt),
        );
      }
    } catch {
      // Non-critical stats sampling failure
    }
  };
  const statsInterval = setInterval(() => void sampleStats(), 15_000);
  statsInterval.unref?.();

  if (opts.startHttpServer !== false) {
    await metricsApp.listen({ host: config.HOST, port: config.SCHEDULER_METRICS_PORT });
  }

  timerSweeper.start();
  leaseReaper.start();
  signalSweeper.start();

  const stop = async () => {
    clearInterval(statsInterval);
    await Promise.all([timerSweeper.stop(), leaseReaper.stop(), signalSweeper.stop()]);
    await metricsApp.close();
    await redis.close();
    if (ownsPool) {
      await systemPool.end();
    }
  };

  return { timerSweeper, leaseReaper, signalSweeper, metricsApp, metrics, stop };
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const otel = initOtelSdk("chronograph-scheduler");
  startScheduler()
    .then((handle) => {
      const shutdown = async () => {
        await handle.stop();
        await otel.shutdown();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
    })
    .catch((err) => {
      console.error("Failed to start Chronograph scheduler:", err);
      process.exit(1);
    });
}
