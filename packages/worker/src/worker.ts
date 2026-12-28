import { randomUUID } from "node:crypto";
import { replayWorkflowTurn } from "@hrbn/chronograph-core";
import {
  defaultPayloadCodec,
  NonRetryableError,
  toSerializedErrorEnvelope,
  type ClaimedTask,
  type CompleteTurnRequest,
  type PayloadCodec,
  type QueueMode,
  type TaskType,
} from "@hrbn/chronograph-protocol";
import {
  getTracer,
  injectTraceContext,
  withLinkedSpan,
  type ChronographMetrics,
} from "@hrbn/chronograph-protocol/telemetry";
import type { AnyActivityDefinition, AnyWorkflowDefinition } from "@hrbn/chronograph-sdk";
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
            const work = this.dispatchTask(task)
              .catch((err) => {
                if (!this.stopping) {
                  this.onError(err);
                }
              })
              .finally(() => {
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
    // Defensive client-side shadow/live isolation check for BOTH activities and workflow turns
    if (task.queueMode !== this.queueMode) {
      await this.transport.releaseTask(task.id, { fenceToken: task.fenceToken });
      return;
    }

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

    try {
      await this.executeWorkflowTurn(task, workflow);
    } catch (err) {
      await this.failTurnForRetry(task, err);
      throw err;
    }
  }

  /**
   * Replays one turn and commits its outcome. Throws if the history cannot be read or decoded,
   * the replay itself throws, or the control plane rejects the commit.
   */
  private async executeWorkflowTurn(task: ClaimedTask, workflow: AnyWorkflowDefinition): Promise<void> {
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
    const baseTurnComplete = {
      taskType: "WORKFLOW_TURN" as const,
      fenceToken: task.fenceToken,
      expectedLastSeq: task.lastSeq,
      workerBuildId: this.workerBuildId,
      traceContext,
    };

    switch (result.kind) {
      case "QUARANTINE":
        await this.commitTurn(task.id, {
          ...baseTurnComplete,
          outcome: "QUARANTINE",
          commands: [],
          quarantineDiff: result.diff,
          hasRaceResolution: false,
        });
        return;
      case "COMPLETE": {
        let encodedOutput;
        try {
          encodedOutput = this.codec.encode(result.output);
        } catch (err) {
          await this.commitTurn(task.id, {
            ...baseTurnComplete,
            outcome: "FAIL",
            commands: result.commands,
            error: toSerializedErrorEnvelope(err, "WORKFLOW_ERROR", false).envelope,
            hasRaceResolution: result.hasRaceResolution,
          });
          return;
        }
        await this.commitTurn(task.id, {
          ...baseTurnComplete,
          outcome: "COMPLETE",
          commands: result.commands,
          output: encodedOutput,
          hasRaceResolution: result.hasRaceResolution,
        });
        return;
      }
      case "CONTINUE_AS_NEW": {
        let encodedNextInput;
        try {
          encodedNextInput = this.codec.encode(result.nextInput);
        } catch (err) {
          await this.commitTurn(task.id, {
            ...baseTurnComplete,
            outcome: "FAIL",
            commands: result.commands,
            error: toSerializedErrorEnvelope(err, "WORKFLOW_ERROR", false).envelope,
            hasRaceResolution: result.hasRaceResolution,
          });
          return;
        }
        await this.commitTurn(task.id, {
          ...baseTurnComplete,
          outcome: "CONTINUE_AS_NEW",
          commands: result.commands,
          nextInput: encodedNextInput,
          hasRaceResolution: result.hasRaceResolution,
        });
        return;
      }
      case "FAIL":
        await this.commitTurn(task.id, {
          ...baseTurnComplete,
          outcome: "FAIL",
          commands: result.commands,
          error: result.error,
          hasRaceResolution: result.hasRaceResolution,
        });
        return;
      case "SUSPEND":
        await this.commitTurn(task.id, {
          ...baseTurnComplete,
          outcome: "SUSPEND",
          commands: result.commands,
          hasRaceResolution: result.hasRaceResolution,
        });
        return;
    }
  }

  private async commitTurn(taskId: string, req: CompleteTurnRequest): Promise<void> {
    const res = await this.transport.completeTask(taskId, req);
    // 409: the lease was lost and another worker holds the turn, so there is nothing to report.
    if ((res.status >= 200 && res.status < 300) || res.status === 409) return;
    const reason = describeRejection(res.body);
    throw new Error(
      `Control plane rejected the ${req.outcome} commit of turn ${taskId} with status ${res.status}${reason ? `: ${reason}` : ""}`,
    );
  }

  /**
   * Reports a turn that threw as a retryable failure. The control plane retries it after a
   * backoff until its max_attempts are used up, and then fails the run with this error. Without
   * the report the lease would expire, and the run would fail with LEASE_EXPIRED_EXHAUSTED.
   */
  private async failTurnForRetry(task: ClaimedTask, err: unknown): Promise<void> {
    const { envelope, retryable } = toSerializedErrorEnvelope(err, "WORKFLOW_TURN_ERROR", true);
    // If the report fails, the lease expires instead, and the lease reaper retries the turn.
    try {
      const res = await this.transport.failTask(task.id, {
        fenceToken: task.fenceToken,
        workerBuildId: this.workerBuildId,
        error: envelope,
        retryable,
      });
      if ((res.status < 200 || res.status >= 300) && res.status !== 409) {
        this.onError(new Error(`Control plane rejected the failure report of turn ${task.id} with status ${res.status}`));
      }
    } catch (failErr) {
      this.onError(failErr);
    }
  }
}

function describeRejection(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") {
    return body.error;
  }
  return undefined;
}
