import type pg from "pg";
import { sweepExpiredLeasesBatch, type WakeupHint } from "@chronograph/db";
import type { ChronographMetrics } from "@chronograph/protocol/telemetry";

export interface LeaseReaperOptions {
  pool: pg.Pool;
  metrics: ChronographMetrics;
  batchSize?: number;
  intervalMs?: number;
  onWakeups?: (wakeups: WakeupHint[]) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

export class LeaseReaper {
  private readonly pool: pg.Pool;
  private readonly metrics: ChronographMetrics;
  private readonly batchSize: number;
  private readonly intervalMs: number;
  private readonly onWakeups: (wakeups: WakeupHint[]) => void | Promise<void>;
  private readonly onError: (err: unknown) => void;

  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(opts: LeaseReaperOptions) {
    this.pool = opts.pool;
    this.metrics = opts.metrics;
    this.batchSize = opts.batchSize ?? 100;
    this.intervalMs = opts.intervalMs ?? 1_000;
    this.onWakeups = opts.onWakeups ?? (() => {});
    this.onError = opts.onError ?? (() => {});
  }

  async runOnce(): Promise<{ reclaimedCount: number; deadLetteredCount: number }> {
    const res = await sweepExpiredLeasesBatch(this.pool, this.batchSize);
    this.metrics.schedulerLastTickTimestampSeconds.set(Date.now() / 1000);
    for (const w of res.wakeups) {
      this.metrics.leaseReclaimsTotal.inc({ queue_name: w.queueName });
    }
    if (res.deadLetteredCount > 0) {
      this.metrics.deadLetterTasksTotal.inc(
        { queue_name: "default", task_type: "ACTIVITY", error_class: "LEASE_EXPIRED_EXHAUSTED" },
        res.deadLetteredCount,
      );
    }
    if (res.wakeups.length > 0) {
      await this.onWakeups(res.wakeups);
    }
    return {
      reclaimedCount: res.reclaimedCount,
      deadLetteredCount: res.deadLetteredCount,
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
    while (!signal.aborted) {
      try {
        const res = await this.runOnce();
        if (res.reclaimedCount + res.deadLetteredCount >= this.batchSize) {
          continue;
        }
      } catch (err) {
        if (!signal.aborted) {
          this.onError(err);
        }
      }
      await sleepAbortable(this.intervalMs, signal);
    }
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
