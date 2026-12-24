import type pg from "pg";
import { sweepUnconsumedSignalsBatch, type WakeupHint } from "@hrbn/chronograph-db";
import type { ChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import { PeriodicSweeper } from "./periodic-sweeper.js";

export interface SignalSweeperOptions {
  pool: pg.Pool;
  metrics: ChronographMetrics;
  batchSize?: number;
  intervalMs?: number;
  onWakeups?: (wakeups: WakeupHint[]) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

export class SignalSweeper extends PeriodicSweeper {
  private readonly pool: pg.Pool;
  private readonly metrics: ChronographMetrics;
  private readonly batchSize: number;
  private readonly intervalMs: number;
  private readonly onWakeups: (wakeups: WakeupHint[]) => void | Promise<void>;

  constructor(opts: SignalSweeperOptions) {
    super(opts.onError);
    this.pool = opts.pool;
    this.metrics = opts.metrics;
    this.batchSize = opts.batchSize ?? 100;
    this.intervalMs = opts.intervalMs ?? 250;
    this.onWakeups = opts.onWakeups ?? (() => {});
  }

  async runOnce(): Promise<{ coalescedCount: number }> {
    const res = await sweepUnconsumedSignalsBatch(this.pool, this.batchSize);
    this.metrics.schedulerLastTickTimestampSeconds.set(Date.now() / 1000);
    if (res.wakeups.length > 0) {
      await this.onWakeups(res.wakeups);
    }
    return { coalescedCount: res.coalescedCount };
  }

  protected async tick(): Promise<number> {
    await this.runOnce();
    return this.intervalMs;
  }

  protected override onTickError(): number {
    return this.intervalMs;
  }
}
