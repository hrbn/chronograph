import type pg from "pg";
import { sweepDueTimersBatch, type WakeupHint } from "@chronograph/db";
import {
  getTracer,
  withLinkedSpan,
  type ChronographMetrics,
} from "@chronograph/protocol/telemetry";
import { sleepAbortable } from "./sleep.js";

export interface TimerSweeperOptions {
  pool: pg.Pool;
  metrics: ChronographMetrics;
  batchSize?: number;
  minIdleMs?: number;
  maxIdleMs?: number;
  onWakeups?: (wakeups: WakeupHint[]) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

export class TimerSweeper {
  private readonly pool: pg.Pool;
  private readonly metrics: ChronographMetrics;
  private readonly batchSize: number;
  private readonly minIdleMs: number;
  private readonly maxIdleMs: number;
  private readonly onWakeups: (wakeups: WakeupHint[]) => void | Promise<void>;
  private readonly onError: (err: unknown) => void;

  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(opts: TimerSweeperOptions) {
    this.pool = opts.pool;
    this.metrics = opts.metrics;
    this.batchSize = opts.batchSize ?? 100;
    this.minIdleMs = opts.minIdleMs ?? 250;
    this.maxIdleMs = opts.maxIdleMs ?? 1_000;
    this.onWakeups = opts.onWakeups ?? (() => {});
    this.onError = opts.onError ?? (() => {});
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

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    this.loopPromise = this.loop(this.abortController.signal);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abortController?.abort();
    await this.loopPromise;
    this.loopPromise = null;
    this.abortController = null;
  }

  private async loop(signal: AbortSignal): Promise<void> {
    let idleMs = this.minIdleMs;
    while (!signal.aborted) {
      try {
        const res = await this.runOnce();
        if (res.candidateCount >= this.batchSize) {
          idleMs = this.minIdleMs;
          continue;
        }
        if (res.firedCount > 0) {
          idleMs = this.minIdleMs;
        } else {
          idleMs = Math.min(this.maxIdleMs, Math.floor(idleMs * 2));
        }
      } catch (err) {
        if (!signal.aborted) {
          this.onError(err);
        }
        idleMs = this.maxIdleMs;
      }
      await sleepAbortable(idleMs, signal);
    }
  }
}
