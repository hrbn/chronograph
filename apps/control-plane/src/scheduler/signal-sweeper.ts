import type pg from "pg";
import { sweepUnconsumedSignalsBatch, type WakeupHint } from "@chronograph/db";
import type { ChronographMetrics } from "@chronograph/protocol/telemetry";

export interface SignalSweeperOptions {
  pool: pg.Pool;
  metrics: ChronographMetrics;
  batchSize?: number;
  intervalMs?: number;
  onWakeups?: (wakeups: WakeupHint[]) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

export class SignalSweeper {
  private readonly pool: pg.Pool;
  private readonly metrics: ChronographMetrics;
  private readonly batchSize: number;
  private readonly intervalMs: number;
  private readonly onWakeups: (wakeups: WakeupHint[]) => void | Promise<void>;
  private readonly onError: (err: unknown) => void;

  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(opts: SignalSweeperOptions) {
    this.pool = opts.pool;
    this.metrics = opts.metrics;
    this.batchSize = opts.batchSize ?? 100;
    this.intervalMs = opts.intervalMs ?? 250;
    this.onWakeups = opts.onWakeups ?? (() => {});
    this.onError = opts.onError ?? (() => {});
  }

  async runOnce(): Promise<{ coalescedCount: number }> {
    const res = await sweepUnconsumedSignalsBatch(this.pool, this.batchSize);
    this.metrics.schedulerLastTickTimestampSeconds.set(Date.now() / 1000);
    if (res.wakeups.length > 0) {
      await this.onWakeups(res.wakeups);
    }
    return { coalescedCount: res.coalescedCount };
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
        await this.runOnce();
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
