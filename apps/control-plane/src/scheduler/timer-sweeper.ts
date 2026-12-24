import type pg from "pg";
import { sweepDueTimersBatch, type WakeupHint } from "@hrbn/chronograph-db";
import {
  getTracer,
  withLinkedSpan,
  type ChronographMetrics,
} from "@hrbn/chronograph-protocol/telemetry";
import { PeriodicSweeper } from "./periodic-sweeper.js";

export interface TimerSweeperOptions {
  pool: pg.Pool;
  metrics: ChronographMetrics;
  batchSize?: number;
  minIdleMs?: number;
  maxIdleMs?: number;
  onWakeups?: (wakeups: WakeupHint[]) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

export class TimerSweeper extends PeriodicSweeper {
  private readonly pool: pg.Pool;
  private readonly metrics: ChronographMetrics;
  private readonly batchSize: number;
  private readonly minIdleMs: number;
  private readonly maxIdleMs: number;
  private readonly onWakeups: (wakeups: WakeupHint[]) => void | Promise<void>;
  private idleMs: number;

  constructor(opts: TimerSweeperOptions) {
    super(opts.onError);
    this.pool = opts.pool;
    this.metrics = opts.metrics;
    this.batchSize = opts.batchSize ?? 100;
    this.minIdleMs = opts.minIdleMs ?? 250;
    this.maxIdleMs = opts.maxIdleMs ?? 1_000;
    this.idleMs = this.minIdleMs;
    this.onWakeups = opts.onWakeups ?? (() => {});
  }

  async runOnce(): Promise<{ firedCount: number; candidateCount: number; maxLagMs: number }> {
    const res = await sweepDueTimersBatch(this.pool, this.batchSize);
    this.metrics.schedulerLastTickTimestampSeconds.set(Date.now() / 1000);
    if (res.firedCount > 0) {
      this.metrics.timerFireLagSeconds.observe(res.maxLagMs / 1000);
      const tracer = getTracer("chronograph-scheduler");
      for (const t of res.firedTimers) {
        await withLinkedSpan(
          tracer,
          "chronograph.scheduler.timer_fired",
          {
            links: [t.traceContext],
            attributes: {
              "chronograph.run_id": t.runId,
              "chronograph.timer_kind": t.kind,
            },
          },
          async () => {},
        );
      }
    }
    if (res.wakeups.length > 0) {
      await this.onWakeups(res.wakeups);
    }
    return {
      firedCount: res.firedCount,
      candidateCount: res.candidateCount,
      maxLagMs: res.maxLagMs,
    };
  }

  protected async tick(): Promise<number> {
    const res = await this.runOnce();
    if (res.candidateCount >= this.batchSize) {
      this.idleMs = this.minIdleMs;
      return 0;
    }
    if (res.firedCount > 0) {
      this.idleMs = this.minIdleMs;
    } else {
      this.idleMs = Math.min(this.maxIdleMs, Math.floor(this.idleMs * 2));
    }
    return this.idleMs;
  }

  protected override onTickError(): number {
    this.idleMs = this.maxIdleMs;
    return this.maxIdleMs;
  }
}
