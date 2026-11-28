import type pg from "pg";
import { sweepExpiredLeasesBatch, type WakeupHint } from "@chronograph/db";
import {
  getTracer,
  withLinkedSpan,
  type ChronographMetrics,
} from "@chronograph/protocol/telemetry";
import { sleepAbortable } from "./sleep.js";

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
    const tracer = getTracer("chronograph-scheduler");

    for (const r of res.reclaimedTasks) {
      this.metrics.leaseReclaimsTotal.inc({ queue_name: r.queueName });
      await withLinkedSpan(
        tracer,
        "chronograph.scheduler.lease_reclaimed",
        {
          links: [r.traceContext],
          attributes: {
            "chronograph.run_id": r.runId,
            "chronograph.task_id": r.taskId,
            "chronograph.queue_name": r.queueName,
            "chronograph.task_type": r.taskType,
            ...(r.previousOwner ? { "chronograph.previous_owner": r.previousOwner } : {}),
          },
        },
        async () => {},
      );
    }

    for (const d of res.deadLetteredTasks) {
      this.metrics.deadLetterTasksTotal.inc({
        queue_name: d.queueName,
        task_type: d.taskType,
        error_class: "LEASE_EXPIRED_EXHAUSTED",
      });
      await withLinkedSpan(
        tracer,
        "chronograph.scheduler.lease_dead_lettered",
        {
          links: [d.traceContext],
          attributes: {
            "chronograph.run_id": d.runId,
            "chronograph.task_id": d.taskId,
            "chronograph.queue_name": d.queueName,
            "chronograph.task_type": d.taskType,
          },
        },
        async () => {},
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
