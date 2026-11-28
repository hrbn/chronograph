import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  claimTaskBatch,
  completeActivityTask,
  completeWorkflowTurn,
  withTenantTx,
} from "@chronograph/db";
import { defaultPayloadCodec } from "@chronograph/protocol";
import { defineActivity, defineWorkflow } from "@chronograph/sdk";
import {
  ChronographWorker,
  createClientCredentialsAuthProvider,
  HttpWorkerTransport,
  type WorkerTransport,
} from "@chronograph/worker";
import { z } from "zod";

export interface B1TierResult {
  path: "direct-postgres" | "control-plane-http";
  workers: number;
  warmupSeconds: number;
  measureSeconds: number;
  workflowsCompleted: number;
  transitionsCompleted: number;
  transitionsPerSec: number;
  workflowsPerSec: number;
  scheduleToStartP50Ms: number;
  scheduleToStartP95Ms: number;
  scheduleToStartP99Ms: number;
  commitP95Ms: number;
  commitP99Ms: number;
}

export interface B1Report {
  suite: "B1";
  stepsPerWorkflow: number;
  payloadBytes: number;
  tiers: B1TierResult[];
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

const ONE_KB_PAD = "x".repeat(950);

async function runDirectPostgresTier(opts: {
  apiPool: pg.Pool;
  tenantId: string;
  workers: number;
  warmupSec: number;
  measureSec: number;
}): Promise<B1TierResult> {
  const queueName = `bench-b1-pg-${opts.workers}-${randomUUID().slice(0, 6)}`;
  const payload = defaultPayloadCodec.encode({ pad: ONE_KB_PAD, step: 0 });
  const encodedStr = JSON.stringify(payload);

  const measureStartMs = Date.now() + opts.warmupSec * 1_000;
  const endMs = measureStartMs + opts.measureSec * 1_000;

  let workflowsCompleted = 0;
  let transitionsCompleted = 0;
  let inFlightRuns = 0;
  const maxInFlight = Math.max(opts.workers * 2, 4);
  const stepsScheduledByRun = new Map<string, number>();
  const schedToStartSamples: number[] = [];
  const commitSamples: number[] = [];

  const startNewRun = async (workerIdx: number) => {
    const wfId = `b1-${workerIdx}-${randomUUID().slice(0, 8)}`;
    const tStart = performance.now();
    const res = await opts.apiPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'bench-5step', $2, $3, $4, $5::jsonb, NULL)",
      [opts.tenantId, wfId, queueName, `idem-${wfId}`, encodedStr],
    );
    const runId = res.rows[0]!.run_id;
    stepsScheduledByRun.set(runId, 0);
    inFlightRuns += 1;
    if (Date.now() >= measureStartMs) {
      transitionsCompleted += 1;
      commitSamples.push(performance.now() - tStart);
    }
  };

  const runWorkerLoop = async (workerIdx: number) => {
    const workerId = `b1-pg-w${workerIdx}`;
    while (Date.now() < endMs) {
      if (inFlightRuns < maxInFlight) {
        await startNewRun(workerIdx);
      }

      // Claim and process ANY ready WORKFLOW_TURN on the shared queue (never dropping other runs)
      const turns = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
        claimTaskBatch(c, {
          tenantId: opts.tenantId,
          namespace: "default",
          queueName,
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
          limit: 2,
          leaseDurationMs: 15_000,
          workerId,
        }),
      );

      for (const turn of turns) {
        if (Date.now() >= measureStartMs && turn.scheduledAt && turn.serverNow) {
          const lagMs = Math.max(
            0,
            new Date(turn.serverNow).getTime() - new Date(turn.scheduledAt).getTime(),
          );
          schedToStartSamples.push(lagMs);
        }

        const stepIdx = stepsScheduledByRun.get(turn.runId) ?? 0;
        const tc0 = performance.now();
        if (stepIdx < 5) {
          stepsScheduledByRun.set(turn.runId, stepIdx + 1);
          await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
            completeWorkflowTurn(c, turn.id, {
              taskType: "WORKFLOW_TURN",
              fenceToken: turn.fenceToken,
              expectedLastSeq: turn.lastSeq,
              workerBuildId: "bench-v1",
              outcome: "SUSPEND",
              hasRaceResolution: false,
              commands: [
                {
                  type: "SCHEDULE_ACTIVITY",
                  commandId: `root/act:${stepIdx}:bench-step`,
                  activityName: "bench-step",
                  input: payload,
                  maxAttempts: 3,
                  timeoutMs: 10_000,
                },
              ],
            }),
          );
          if (Date.now() >= measureStartMs) {
            transitionsCompleted += 1;
            commitSamples.push(performance.now() - tc0);
          }
        } else {
          await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
            completeWorkflowTurn(c, turn.id, {
              taskType: "WORKFLOW_TURN",
              fenceToken: turn.fenceToken,
              expectedLastSeq: turn.lastSeq,
              workerBuildId: "bench-v1",
              outcome: "COMPLETE",
              hasRaceResolution: false,
              commands: [],
              output: payload,
            }),
          );
          stepsScheduledByRun.delete(turn.runId);
          inFlightRuns = Math.max(0, inFlightRuns - 1);
          if (Date.now() >= measureStartMs) {
            transitionsCompleted += 1;
            workflowsCompleted += 1;
            commitSamples.push(performance.now() - tc0);
          }
        }
      }

      // Claim and complete ANY ready ACTIVITY on the shared queue
      const acts = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
        claimTaskBatch(c, {
          tenantId: opts.tenantId,
          namespace: "default",
          queueName,
          queueMode: "live",
          taskType: "ACTIVITY",
          limit: 2,
          leaseDurationMs: 15_000,
          workerId,
        }),
      );

      for (const act of acts) {
        if (Date.now() >= measureStartMs && act.scheduledAt && act.serverNow) {
          const lagMs = Math.max(
            0,
            new Date(act.serverNow).getTime() - new Date(act.scheduledAt).getTime(),
          );
          schedToStartSamples.push(lagMs);
        }
        const ac0 = performance.now();
        await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
          completeActivityTask(c, act.id, {
            taskType: "ACTIVITY",
            fenceToken: act.fenceToken,
            workerBuildId: "bench-v1",
            output: payload,
          }),
        );
        if (Date.now() >= measureStartMs) {
          transitionsCompleted += 1;
          commitSamples.push(performance.now() - ac0);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: opts.workers }, (_, i) => runWorkerLoop(i)));

  schedToStartSamples.sort((a, b) => a - b);
  commitSamples.sort((a, b) => a - b);

  return {
    path: "direct-postgres",
    workers: opts.workers,
    warmupSeconds: opts.warmupSec,
    measureSeconds: opts.measureSec,
    workflowsCompleted,
    transitionsCompleted,
    transitionsPerSec: Number((transitionsCompleted / opts.measureSec).toFixed(1)),
    workflowsPerSec: Number((workflowsCompleted / opts.measureSec).toFixed(1)),
    scheduleToStartP50Ms: percentile(schedToStartSamples, 50),
    scheduleToStartP95Ms: percentile(schedToStartSamples, 95),
    scheduleToStartP99Ms: percentile(schedToStartSamples, 99),
    commitP95Ms: percentile(commitSamples, 95),
    commitP99Ms: percentile(commitSamples, 99),
  };
}

async function runControlPlaneHttpTier(opts: {
  controlPlaneUrl: string;
  apiPool: pg.Pool;
  tenantId: string;
  workerClientId: string;
  workerClientSecret: string;
  workers: number;
  warmupSec: number;
  measureSec: number;
}): Promise<B1TierResult> {
  const queueName = "bench-http";
  const benchStep = defineActivity({
    name: "bench-step",
    input: z.object({ pad: z.string(), step: z.number() }),
    output: z.object({ pad: z.string(), step: z.number() }),
    async run(_ctx, inp) {
      return { pad: inp.pad, step: inp.step + 1 };
    },
  });

  const benchWorkflow = defineWorkflow({
    name: "bench-5step-http",
    queue: queueName,
    input: z.object({ pad: z.string() }),
    async run(ctx, inp) {
      let cur = { pad: inp.pad, step: 0 };
      for (let i = 0; i < 5; i++) {
        cur = await ctx.activity(benchStep, cur);
      }
      return cur;
    },
  });

  const authProvider = createClientCredentialsAuthProvider({
    baseUrl: opts.controlPlaneUrl,
    clientId: opts.workerClientId,
    clientSecret: opts.workerClientSecret,
    workerBuildId: "bench-http-v1",
  });

  const measureStartMs = Date.now() + opts.warmupSec * 1_000;
  const endMs = measureStartMs + opts.measureSec * 1_000;
  const schedToStartSamples: number[] = [];
  const commitSamples: number[] = [];

  const wrapInstrumentedTransport = (inner: WorkerTransport): WorkerTransport => ({
    async claimTasks(req) {
      const res = await inner.claimTasks(req);
      if (Date.now() >= measureStartMs) {
        for (const t of res.tasks) {
          if (t.scheduledAt && t.serverNow) {
            const lagMs = Math.max(
              0,
              new Date(t.serverNow).getTime() - new Date(t.scheduledAt).getTime(),
            );
            schedToStartSamples.push(lagMs);
          }
        }
      }
      return res;
    },
    getRunEvents: (runId, afterSeq) => inner.getRunEvents(runId, afterSeq),
    heartbeatTask: (taskId, req) => inner.heartbeatTask(taskId, req),
    async completeTask(taskId, req) {
      const t0 = performance.now();
      const res = await inner.completeTask(taskId, req);
      if (Date.now() >= measureStartMs && res.status >= 200 && res.status < 300) {
        commitSamples.push(performance.now() - t0);
      }
      return res;
    },
    failTask: (taskId, req) => inner.failTask(taskId, req),
    releaseTask: (taskId, req) => inner.releaseTask(taskId, req),
    close: () => inner.close(),
  });

  const workerInstances: ChronographWorker[] = [];
  for (let i = 0; i < opts.workers; i++) {
    const rawTransport = new HttpWorkerTransport({
      baseUrl: opts.controlPlaneUrl,
      getHeaders: () => authProvider.getHeaders(),
    });
    const w = new ChronographWorker({
      transport: wrapInstrumentedTransport(rawTransport),
      queueName,
      queueMode: "live",
      workerId: `b1-http-w${i}`,
      workerBuildId: "bench-http-v1",
      workflows: [benchWorkflow],
      activities: [benchStep],
      leaseDurationMs: 15_000,
      pollWaitMs: 250,
      concurrency: 2,
      maxBatchSize: 4,
    });
    w.start();
    workerInstances.push(w);
  }

  const encodedInput = JSON.stringify(defaultPayloadCodec.encode({ pad: ONE_KB_PAD }));
  const launchedIds: string[] = [];

  try {
    const driverCount = Math.min(opts.workers * 2, 32);
    await Promise.all(
      Array.from({ length: driverCount }, async (_, d) => {
        while (Date.now() < endMs) {
          const wfId = `b1h-${opts.workers}-${d}-${randomUUID().slice(0, 8)}`;
          const res = await opts.apiPool.query<{ run_id: string }>(
            "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'bench-5step-http', $2, $3, $4, $5::jsonb, NULL)",
            [opts.tenantId, wfId, queueName, `idem-${wfId}`, encodedInput],
          );
          const runId = res.rows[0]!.run_id;
          if (Date.now() >= measureStartMs) {
            launchedIds.push(runId);
          }
          const waitDeadline = Math.min(endMs + 5_000, Date.now() + 15_000);
          while (Date.now() < waitDeadline) {
            const st = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
              c.query<{ status: string }>("SELECT status FROM chronograph.workflow_runs WHERE id = $1", [runId]),
            );
            if (st.rows[0]?.status === "COMPLETED") break;
            await new Promise((r) => setTimeout(r, 20));
          }
        }
      }),
    );

    const compRes = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
      c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM chronograph.workflow_runs
         WHERE id = ANY($1::uuid[]) AND status = 'COMPLETED'`,
        [launchedIds],
      ),
    );
    const workflowsCompleted = Number(compRes.rows[0]?.cnt ?? "0");
    // Each 5-step workflow executes 12 durable transitions (start + 5 turns + 5 activities + complete)
    const transitionsCompleted = workflowsCompleted * 12;
    schedToStartSamples.sort((a, b) => a - b);
    commitSamples.sort((a, b) => a - b);

    return {
      path: "control-plane-http",
      workers: opts.workers,
      warmupSeconds: opts.warmupSec,
      measureSeconds: opts.measureSec,
      workflowsCompleted,
      transitionsCompleted,
      transitionsPerSec: Number((transitionsCompleted / opts.measureSec).toFixed(1)),
      workflowsPerSec: Number((workflowsCompleted / opts.measureSec).toFixed(1)),
      scheduleToStartP50Ms: percentile(schedToStartSamples, 50),
      scheduleToStartP95Ms: percentile(schedToStartSamples, 95),
      scheduleToStartP99Ms: percentile(schedToStartSamples, 99),
      commitP95Ms: percentile(commitSamples, 95),
      commitP99Ms: percentile(commitSamples, 99),
    };
  } finally {
    await Promise.all(workerInstances.map((w) => w.stop()));
    authProvider.stop();
  }
}

export async function runB1Throughput(opts: {
  apiPool: pg.Pool;
  tenantId: string;
  controlPlaneUrl?: string;
  workerClientId: string;
  workerClientSecret: string;
  warmupSec: number;
  measureSec: number;
}): Promise<B1Report> {
  const workerCounts = [1, 4, 16, 32];
  const tiers: B1TierResult[] = [];

  for (const w of workerCounts) {
    console.log(`  [B1 direct-postgres] workers=${w} (warmup=${opts.warmupSec}s, measure=${opts.measureSec}s)...`);
    tiers.push(
      await runDirectPostgresTier({
        apiPool: opts.apiPool,
        tenantId: opts.tenantId,
        workers: w,
        warmupSec: opts.warmupSec,
        measureSec: opts.measureSec,
      }),
    );
  }

  if (opts.controlPlaneUrl) {
    for (const w of workerCounts) {
      console.log(`  [B1 control-plane-http] workers=${w} (warmup=${opts.warmupSec}s, measure=${opts.measureSec}s)...`);
      tiers.push(
        await runControlPlaneHttpTier({
          controlPlaneUrl: opts.controlPlaneUrl,
          apiPool: opts.apiPool,
          tenantId: opts.tenantId,
          workerClientId: opts.workerClientId,
          workerClientSecret: opts.workerClientSecret,
          workers: w,
          warmupSec: opts.warmupSec,
          measureSec: opts.measureSec,
        }),
      );
    }
  }

  return {
    suite: "B1",
    stepsPerWorkflow: 5,
    payloadBytes: 1024,
    tiers,
  };
}
