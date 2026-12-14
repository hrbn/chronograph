import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  claimTaskBatch,
  completeActivityTask,
  completeWorkflowTurn,
  startWorkflowRun,
  withTenantTx,
} from "@hrbn/chronograph-db";
import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";
import { percentile } from "./b1-throughput.js";

export interface B2Sample {
  elapsedSec: number;
  transitionsInWindow: number;
  transitionsPerSec: number;
  p99CommitMs: number;
  taskQueueLiveTuples: number;
  taskQueueDeadTuples: number;
  taskQueueTableBytes: number;
  autovacuumCount: number;
  walMBPerSec: number;
}

export interface B2Report {
  suite: "B2";
  mode: "soak" | "smoke";
  durationSeconds: number;
  targetTransitionsPerSec: number;
  totalTransitions: number;
  initialP99Ms: number;
  finalP99Ms: number;
  p99DriftPercent: number;
  maxDeadTuples: number;
  samples: B2Sample[];
}

export async function runB2BloatSoak(opts: {
  adminPool: pg.Pool;
  apiPool: pg.Pool;
  tenantId: string;
  mode: "soak" | "smoke";
  durationSeconds: number;
  sampleIntervalSeconds?: number;
  targetTransitionsPerSec?: number;
}): Promise<B2Report> {
  const sampleIntervalSec = opts.sampleIntervalSeconds ?? 30;
  const targetTps = opts.targetTransitionsPerSec ?? 300;
  const queueName = `bench-b2-${randomUUID().slice(0, 6)}`;
  const payload = defaultPayloadCodec.encode({ soak: true, data: "b2".repeat(200) });

  const startMs = Date.now();
  const endMs = startMs + opts.durationSeconds * 1_000;
  let totalTransitions = 0;
  let windowTransitions = 0;
  let windowLatencies: number[] = [];
  const samples: B2Sample[] = [];

  const readWalLsn = async (): Promise<string> => {
    const res = await opts.adminPool.query<{ lsn: string }>("SELECT pg_current_wal_lsn()::text AS lsn");
    return res.rows[0]!.lsn;
  };

  let prevLsn = await readWalLsn();
  let prevSampleMs = startMs;

  const takeSample = async () => {
    const now = Date.now();
    const dtSec = Math.max(0.5, (now - prevSampleMs) / 1000);
    const curLsn = await readWalLsn();
    const walRes = await opts.adminPool.query<{ bytes: string }>(
      "SELECT pg_wal_lsn_diff($1::pg_lsn, $2::pg_lsn)::text AS bytes",
      [curLsn, prevLsn],
    );
    const statRes = await opts.adminPool.query<{
      n_live_tup: string;
      n_dead_tup: string;
      autovacuum_count: string;
      size_bytes: string;
    }>(
      `SELECT n_live_tup::text, n_dead_tup::text, autovacuum_count::text,
              pg_total_relation_size('chronograph.task_queue')::text AS size_bytes
       FROM pg_stat_user_tables
       WHERE schemaname = 'chronograph' AND relname = 'task_queue'`,
    );
    const st = statRes.rows[0];
    const sorted = [...windowLatencies].sort((a, b) => a - b);
    const sample: B2Sample = {
      elapsedSec: Math.round((now - startMs) / 1000),
      transitionsInWindow: windowTransitions,
      transitionsPerSec: Number((windowTransitions / dtSec).toFixed(1)),
      p99CommitMs: percentile(sorted, 99),
      taskQueueLiveTuples: Number(st?.n_live_tup ?? "0"),
      taskQueueDeadTuples: Number(st?.n_dead_tup ?? "0"),
      taskQueueTableBytes: Number(st?.size_bytes ?? "0"),
      autovacuumCount: Number(st?.autovacuum_count ?? "0"),
      walMBPerSec: Number((Number(walRes.rows[0]?.bytes ?? "0") / (1024 * 1024) / dtSec).toFixed(2)),
    };
    samples.push(sample);
    console.log(
      `  [B2 ${opts.mode}] t=${sample.elapsedSec}s tps=${sample.transitionsPerSec} p99=${sample.p99CommitMs}ms dead_tup=${sample.taskQueueDeadTuples} wal=${sample.walMBPerSec}MB/s`,
    );
    windowTransitions = 0;
    windowLatencies = [];
    prevLsn = curLsn;
    prevSampleMs = now;
  };

  // Sampler loop every sampleIntervalSec
  const samplerPromise = (async () => {
    while (Date.now() < endMs) {
      const waitMs = Math.min(sampleIntervalSec * 1_000, Math.max(0, endMs - Date.now()));
      await new Promise((r) => setTimeout(r, waitMs));
      await takeSample();
    }
  })();

  // 8 concurrent workers pacing toward targetTps, each using its own per-worker queue lane
  // so claimed turns and activities never mix across runs or leak orphaned task_queue rows.
  const workerCount = 8;
  const runWorker = async (idx: number) => {
    const workerId = `b2-w${idx}`;
    const workerQueue = `${queueName}-${idx}`;
    while (Date.now() < endMs) {
      const wfId = `b2-${idx}-${randomUUID().slice(0, 8)}`;
      const t0 = performance.now();
      await startWorkflowRun(opts.apiPool, {
        tenantId: opts.tenantId,
        namespace: "default",
        workflowName: "bench-soak",
        workflowId: wfId,
        queueName: workerQueue,
        idempotencyKey: `idem-${wfId}`,
        input: payload,
      });
      windowLatencies.push(performance.now() - t0);
      totalTransitions += 1;
      windowTransitions += 1;

      const [turn1] = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
        claimTaskBatch(c, {
          tenantId: opts.tenantId,
          namespace: "default",
          queueName: workerQueue,
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
          limit: 1,
          leaseDurationMs: 15_000,
          workerId,
        }),
      );
      if (!turn1) continue;
      const t1 = performance.now();
      const res1 = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
        completeWorkflowTurn(c, turn1.id, {
          taskType: "WORKFLOW_TURN",
          fenceToken: turn1.fenceToken,
          expectedLastSeq: turn1.lastSeq,
          workerBuildId: "b2-v1",
          outcome: "SUSPEND",
          hasRaceResolution: false,
          commands: [
            {
              type: "SCHEDULE_ACTIVITY",
              commandId: "root/act:0:soak-step",
              activityName: "soak-step",
              input: payload,
              maxAttempts: 3,
              timeoutMs: 10_000,
            },
          ],
        }),
      );
      if (!res1.ok) continue;
      windowLatencies.push(performance.now() - t1);
      totalTransitions += 1;
      windowTransitions += 1;

      const [act] = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
        claimTaskBatch(c, {
          tenantId: opts.tenantId,
          namespace: "default",
          queueName: workerQueue,
          queueMode: "live",
          taskType: "ACTIVITY",
          limit: 1,
          leaseDurationMs: 15_000,
          workerId,
        }),
      );
      if (!act) continue;
      const t2 = performance.now();
      const res2 = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
        completeActivityTask(c, act.id, {
          taskType: "ACTIVITY",
          fenceToken: act.fenceToken,
          workerBuildId: "b2-v1",
          output: payload,
        }),
      );
      if (!res2.ok) continue;
      windowLatencies.push(performance.now() - t2);
      totalTransitions += 1;
      windowTransitions += 1;

      const [turn2] = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
        claimTaskBatch(c, {
          tenantId: opts.tenantId,
          namespace: "default",
          queueName: workerQueue,
          queueMode: "live",
          taskType: "WORKFLOW_TURN",
          limit: 1,
          leaseDurationMs: 15_000,
          workerId,
        }),
      );
      if (!turn2) continue;
      const t3 = performance.now();
      const res3 = await withTenantTx(opts.apiPool, opts.tenantId, (c) =>
        completeWorkflowTurn(c, turn2.id, {
          taskType: "WORKFLOW_TURN",
          fenceToken: turn2.fenceToken,
          expectedLastSeq: turn2.lastSeq,
          workerBuildId: "b2-v1",
          outcome: "COMPLETE",
          hasRaceResolution: false,
          commands: [],
          output: payload,
        }),
      );
      if (!res3.ok) continue;
      windowLatencies.push(performance.now() - t3);
      totalTransitions += 1;
      windowTransitions += 1;

      // Accurate target-TPS pacing so the soak holds steady near targetTps
      const expectedElapsedMs = (totalTransitions / targetTps) * 1_000;
      const aheadMs = expectedElapsedMs - (Date.now() - startMs);
      if (aheadMs > 2) {
        await new Promise((r) => setTimeout(r, Math.min(aheadMs, 250)));
      }
    }
  };

  await Promise.all([samplerPromise, ...Array.from({ length: workerCount }, (_, i) => runWorker(i))]);

  const initialP99 = samples[0]?.p99CommitMs ?? 0;
  const finalP99 = samples[samples.length - 1]?.p99CommitMs ?? 0;
  const driftPct = initialP99 > 0 ? Number((((finalP99 - initialP99) / initialP99) * 100).toFixed(1)) : 0;
  const maxDeadTuples = Math.max(0, ...samples.map((s) => s.taskQueueDeadTuples));

  return {
    suite: "B2",
    mode: opts.mode,
    durationSeconds: opts.durationSeconds,
    targetTransitionsPerSec: targetTps,
    totalTransitions,
    initialP99Ms: initialP99,
    finalP99Ms: finalP99,
    p99DriftPercent: driftPct,
    maxDeadTuples,
    samples,
  };
}
