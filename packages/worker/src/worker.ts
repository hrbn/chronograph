import { randomUUID } from "node:crypto";
import { replayWorkflowTurn } from "@chronograph/core";
import {
  defaultPayloadCodec,
  NonRetryableError,
  type ClaimedTask,
  type PayloadCodec,
  type QueueMode,
  type TaskType,
} from "@chronograph/protocol";
import {
  getTracer,
  injectTraceContext,
  withLinkedSpan,
  type ChronographMetrics,
} from "@chronograph/protocol/telemetry";
import type { AnyActivityDefinition, AnyWorkflowDefinition } from "@chronograph/sdk";
import { executeActivityTask } from "./activity-runner.js";
import type { WorkerTransport } from "./transport.js";

export interface ChronographWorkerOptions {
  transport: WorkerTransport;
  queueName: string;
  queueMode?: QueueMode;
  workerId?: string;
  workerBuildId?: string;
  workflows?: readonly AnyWorkflowDefinition[];
  activities?: readonly AnyActivityDefinition[];
  leaseDurationMs?: number;
  pollWaitMs?: number;
  drainTimeoutMs?: number;
  maxBatchSize?: number;
  concurrency?: number;
  codec?: PayloadCodec;
  metrics?: ChronographMetrics;
  onError?: (err: unknown) => void;
}

export class ChronographWorker {
  private readonly transport: WorkerTransport;
  private readonly queueName: string;
  private readonly queueMode: QueueMode;
  private readonly workerId: string;
  private readonly workerBuildId: string;
  private readonly workflows = new Map<string, AnyWorkflowDefinition>();
  private readonly activities = new Map<string, AnyActivityDefinition>();
  private readonly leaseDurationMs: number;
  private readonly explicitPollWaitMs: number | undefined;
  private readonly drainTimeoutMs: number;
  private readonly maxBatchSize: number;
  private readonly concurrency: number;
  private readonly codec: PayloadCodec;
  private readonly metrics: ChronographMetrics | undefined;
  private readonly onError: (err: unknown) => void;

  private running = false;
  private stopping = false;
  private readonly drainAbort = new AbortController();
  private readonly inFlight = new Set<Promise<void>>();
  private pollLoops: Promise<void>[] = [];

  constructor(opts: ChronographWorkerOptions) {
    this.transport = opts.transport;
    this.queueName = opts.queueName;
    this.queueMode = opts.queueMode ?? "live";
    this.workerId = opts.workerId ?? process.env.CHRONOGRAPH_WORKER_ID ?? `worker-${randomUUID().slice(0, 8)}`;
    this.workerBuildId = opts.workerBuildId ?? process.env.CHRONOGRAPH_WORKER_BUILD_ID ?? "dev";
    this.leaseDurationMs = opts.leaseDurationMs ?? 30_000;
    this.explicitPollWaitMs = opts.pollWaitMs;
    this.drainTimeoutMs = opts.drainTimeoutMs ?? 30_000;
    this.maxBatchSize = opts.maxBatchSize ?? 5;
    this.concurrency = Math.max(1, opts.concurrency ?? 1);
    this.codec = opts.codec ?? defaultPayloadCodec;
    this.metrics = opts.metrics;
    this.onError = opts.onError ?? (() => {});

    for (const wf of opts.workflows ?? []) {
      this.workflows.set(wf.name, wf);
    }
    for (const act of opts.activities ?? []) {
      this.activities.set(act.name, act);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.pollLoops = [];
    if (this.workflows.size > 0) {
      this.pollLoops.push(this.runPollLoop("WORKFLOW_TURN"));
    }
    if (this.activities.size > 0) {
      this.pollLoops.push(this.runPollLoop("ACTIVITY"));
    }
  }

  async stop(): Promise<void> {
    if (!this.running || this.stopping) return;
    this.stopping = true;
    const drainStartedAt = performance.now();

    const drainTimer = setTimeout(() => {
      this.drainAbort.abort(new Error("SIGTERM drain timeout reached"));
    }, this.drainTimeoutMs);
    drainTimer.unref?.();

    try {
      await Promise.allSettled(this.pollLoops);
      await Promise.allSettled([...this.inFlight]);
    } finally {
      clearTimeout(drainTimer);
      this.metrics?.workerDrainDurationSeconds.observe((performance.now() - drainStartedAt) / 1000);
      this.running = false;
      await this.transport.close();
    }
  }

  private nextPollWaitMs(): number {
    if (this.explicitPollWaitMs !== undefined) return this.explicitPollWaitMs;
    // Jittered 10–15s long-poll window when Redis wake-ups are enabled
    return 10_000 + Math.floor(Math.random() * 5_000);
  }

  private async runPollLoop(taskType: TaskType): Promise<void> {
    while (!this.stopping) {
      try {
        const { tasks } = await this.transport.claimTasks({
          queueName: this.queueName,
          taskType,
          limit: this.maxBatchSize,
          leaseDurationMs: this.leaseDurationMs,
          waitMs: this.nextPollWaitMs(),
          workerId: this.workerId,
        });

        const queue = [...tasks];
        const active = new Set<Promise<void>>();
        const launchNext = () => {
          while (!this.stopping && active.size < this.concurrency && queue.length > 0) {
            const task = queue.shift()!;
            const work = this.dispatchTask(task).finally(() => {
              this.inFlight.delete(work);
              active.delete(work);
            });
            this.inFlight.add(work);
            active.add(work);
          }
        };

        launchNext();
        while (active.size > 0) {
          await Promise.race(active);
          if (this.stopping) break;
          launchNext();
        }

        // Release unstarted prefetched tasks back to PENDING without burning attempt
        while (queue.length > 0) {
          const task = queue.shift()!;
          await this.transport.releaseTask(task.id, { fenceToken: task.fenceToken });
        }

        if (active.size > 0) {
          await Promise.allSettled([...active]);
        }
      } catch (err) {
        if (!this.stopping) {
          this.onError(err);
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    }
  }

  async processSingleTask(task: ClaimedTask): Promise<void> {
    return this.dispatchTask(task);
  }

  private async dispatchTask(task: ClaimedTask): Promise<void> {
    return withLinkedSpan(
      getTracer("chronograph-worker"),
      task.taskType === "ACTIVITY" ? "chronograph.worker.activity" : "chronograph.worker.turn",
      {
        links: [task.traceContext],
        attributes: {
          "chronograph.run_id": task.runId,
          "chronograph.workflow_name": task.workflowName,
          "chronograph.queue_name": this.queueName,
          "chronograph.queue_mode": this.queueMode,
          "chronograph.task_type": task.taskType,
          ...(task.activityName ? { "chronograph.activity_name": task.activityName } : {}),
        },
      },
      () => this.executeTaskInner(task),
    );
  }

  private async executeTaskInner(task: ClaimedTask): Promise<void> {
    if (task.taskType === "ACTIVITY") {
      const activity = task.activityName ? this.activities.get(task.activityName) : undefined;
      if (!activity) {
        await this.transport.failTask(task.id, {
          fenceToken: task.fenceToken,
          workerBuildId: this.workerBuildId,
          error: new NonRetryableError(`Unregistered activity "${String(task.activityName)}"`).toEnvelope(),
          retryable: false,
        });
        return;
      }
      await executeActivityTask({
        task,
        activity,
        workerQueueMode: this.queueMode,
        workerBuildId: this.workerBuildId,
        leaseDurationMs: this.leaseDurationMs,
        transport: this.transport,
        codec: this.codec,
        externalAbortSignal: this.drainAbort.signal,
      });
      return;
    }

    // WORKFLOW_TURN
    const workflow = this.workflows.get(task.workflowName);
    if (!workflow) {
      await this.transport.failTask(task.id, {
        fenceToken: task.fenceToken,
        workerBuildId: this.workerBuildId,
        error: new NonRetryableError(`Unregistered workflow "${task.workflowName}"`).toEnvelope(),
        retryable: false,
      });
      return;
    }

    const { events } = await this.transport.getRunEvents(task.runId);
    const startedEvent = events.find((e) => e.eventType === "WORKFLOW_STARTED");
    const input =
      startedEvent && startedEvent.eventType === "WORKFLOW_STARTED"
        ? this.codec.decode(startedEvent.payload.input)
        : undefined;

    const jsReplayStart = performance.now();
    const result = await replayWorkflowTurn({
      workflowRun: (ctx, rawInput) => workflow.run(ctx, rawInput as never),
      input,
      history: events,
      workerBuildId: this.workerBuildId,
      codec: this.codec,
      ...(task.serverNow !== undefined ? { nowFn: () => new Date(task.serverNow!) } : {}),
    });
    this.metrics?.replayDurationSeconds.observe(
      { phase: "js_replay" },
      (performance.now() - jsReplayStart) / 1000,
    );

    const traceContext = injectTraceContext();

    if (result.kind === "QUARANTINE") {
      await this.transport.completeTask(task.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: task.fenceToken,
        expectedLastSeq: task.lastSeq,
        workerBuildId: this.workerBuildId,
        outcome: "QUARANTINE",
        commands: [],
        quarantineDiff: result.diff,
        hasRaceResolution: false,
        traceContext,
      });
      return;
    }

    if (result.kind === "COMPLETE") {
      await this.transport.completeTask(task.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: task.fenceToken,
        expectedLastSeq: task.lastSeq,
        workerBuildId: this.workerBuildId,
        outcome: "COMPLETE",
        commands: result.commands,
        output: this.codec.encode(result.output),
        hasRaceResolution: result.hasRaceResolution,
        traceContext,
      });
      return;
    }

    if (result.kind === "CONTINUE_AS_NEW") {
      await this.transport.completeTask(task.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: task.fenceToken,
        expectedLastSeq: task.lastSeq,
        workerBuildId: this.workerBuildId,
        outcome: "CONTINUE_AS_NEW",
        commands: result.commands,
        nextInput: this.codec.encode(result.nextInput),
        hasRaceResolution: result.hasRaceResolution,
        traceContext,
      });
      return;
    }

    if (result.kind === "FAIL") {
      await this.transport.completeTask(task.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: task.fenceToken,
        expectedLastSeq: task.lastSeq,
        workerBuildId: this.workerBuildId,
        outcome: "FAIL",
        commands: result.commands,
        error: result.error,
        hasRaceResolution: result.hasRaceResolution,
        traceContext,
      });
      return;
    }

    await this.transport.completeTask(task.id, {
      taskType: "WORKFLOW_TURN",
      fenceToken: task.fenceToken,
      expectedLastSeq: task.lastSeq,
      workerBuildId: this.workerBuildId,
      outcome: "SUSPEND",
      commands: result.commands,
      hasRaceResolution: result.hasRaceResolution,
      traceContext,
    });
  }
}
