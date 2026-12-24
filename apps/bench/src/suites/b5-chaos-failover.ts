import { randomUUID } from "node:crypto";
import { ECSClient, ListTasksCommand, StopTaskCommand } from "@aws-sdk/client-ecs";
import type pg from "pg";
import { startWorkflowRun } from "@hrbn/chronograph-db";
import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";

export interface B5Report {
  suite: "B5";
  workflowsLaunched: number;
  workflowsCompleted: number;
  killsInjected: number;
  duplicateEventSequences: number;
  duplicateActivityCompletions: number;
  deadLetterTasks: number;
  totalElapsedSeconds: number;
  leaseTtlSeconds: number;
  maxRecoverySeconds: number | null;
  recoveryTargetSeconds: number;
  withinRecoverySlo: boolean;
}

export async function runB5ChaosFailover(opts: {
  adminPool: pg.Pool;
  tenantId: string;
  flociEndpoint: string;
  clusterName?: string;
  workerServiceName?: string;
  workflowCount?: number;
  killIntervalSec?: number;
}): Promise<B5Report> {
  const workflowCount = opts.workflowCount ?? 100;
  const killIntervalSec = opts.killIntervalSec ?? 10;
  const cluster = opts.clusterName ?? "chronograph-cluster";
  const serviceName = opts.workerServiceName ?? "worker-live";
  const batchTag = randomUUID().slice(0, 8);

  const ecs = new ECSClient({
    region: process.env.AWS_REGION ?? "us-east-1",
    endpoint: opts.flociEndpoint,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "test",
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "test",
    },
  });

  console.log(`  [B5] Launching ${workflowCount} active vendor-payout workflows under periodic ECS StopTask kills...`);
  const t0 = performance.now();

  const runIds = await Promise.all(
    Array.from({ length: workflowCount }, async (_, i) => {
      const wfId = `b5-chaos-${batchTag}-${i}`;
      const input = defaultPayloadCodec.encode({
        invoiceId: `inv-b5-${i}`,
        vendorId: `vendor-${i % 10}`,
        amountCents: 25_000,
        iban: "DE89370400440532013000",
        simulateDelayMs: 400,
      });
      const res = await startWorkflowRun(opts.adminPool, {
        tenantId: opts.tenantId,
        namespace: "default",
        workflowName: "vendor-payout",
        workflowId: wfId,
        queueName: "payments",
        idempotencyKey: `idem-${wfId}`,
        input,
      });
      return res.runId!;
    }),
  );

  let killsInjected = 0;
  let lastKillAt = Date.now() - killIntervalSec * 1_000 + 1_500;
  let pendingKillRecovery: {
    killedAtMs: number;
    affectedTasks: Array<{ taskId: string; priorAttempt: number }>;
  } | null = null;
  const recoveryTimesSec: number[] = [];
  const deadline = Date.now() + 120_000;

  while (Date.now() < deadline) {
    const counts = await opts.adminPool.query<{ status: string; cnt: string }>(
      `SELECT status, count(*)::text AS cnt FROM chronograph.workflow_runs
       WHERE id = ANY($1::uuid[]) GROUP BY status`,
      [runIds],
    );
    const completed = Number(counts.rows.find((r) => r.status === "COMPLETED")?.cnt ?? "0");

    if (pendingKillRecovery) {
      // Recovery finishes when every task leased by the killed worker has either been re-claimed
      // on a higher attempt (attempt > priorAttempt) or finished (deleted from task_queue).
      const remaining = await opts.adminPool.query<{ id: string; attempt: number; status: string }>(
        `SELECT id, attempt, status
         FROM chronograph.task_queue
         WHERE id = ANY($1::bigint[])`,
        [pendingKillRecovery.affectedTasks.map((t) => t.taskId)],
      );
      const byId = new Map(remaining.rows.map((r) => [r.id, r]));
      const allRecovered = pendingKillRecovery.affectedTasks.every(({ taskId, priorAttempt }) => {
        const cur = byId.get(taskId);
        return !cur || (cur.status === "LEASED" && cur.attempt > priorAttempt);
      });
      if (allRecovered) {
        recoveryTimesSec.push((Date.now() - pendingKillRecovery.killedAtMs) / 1_000);
        pendingKillRecovery = null;
      }
    }

    if (completed === workflowCount) break;

    if (Date.now() - lastKillAt >= killIntervalSec * 1_000) {
      try {
        const listed = await ecs.send(
          new ListTasksCommand({ cluster, serviceName, desiredStatus: "RUNNING" }),
        );
        const target = listed.taskArns?.[0];
        if (target) {
          const targetShortId = target.split("/").pop() ?? target;
          const leasedByTarget = await opts.adminPool.query<{ id: string; attempt: number }>(
            `SELECT id, attempt FROM chronograph.task_queue
             WHERE run_id = ANY($1::uuid[])
               AND status = 'LEASED'
               AND (lease_owner = $2 OR lease_owner LIKE '%' || $3)`,
            [runIds, target, targetShortId],
          );
          await ecs.send(
            new StopTaskCommand({ cluster, task: target, reason: "B5 Chaos Failover Benchmark" }),
          );
          killsInjected += 1;
          lastKillAt = Date.now();
          if (leasedByTarget.rows.length > 0) {
            pendingKillRecovery = {
              killedAtMs: lastKillAt,
              affectedTasks: leasedByTarget.rows.map((r) => ({
                taskId: r.id,
                priorAttempt: r.attempt,
              })),
            };
          }
          console.log(`    [B5] Killed ECS worker task #${killsInjected} (${targetShortId}) | completed=${completed}/${workflowCount}`);
        }
      } catch {
        // Retry on next tick if Floci ECS is reconciling replacement
      }
    }

    await new Promise((r) => setTimeout(r, 400));
  }

  const elapsedSec = (performance.now() - t0) / 1000;

  const finalRes = await opts.adminPool.query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt FROM chronograph.workflow_runs
     WHERE id = ANY($1::uuid[]) AND status = 'COMPLETED'`,
    [runIds],
  );
  const dupSeqRes = await opts.adminPool.query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt FROM (
       SELECT run_id, seq FROM chronograph.workflow_events
       WHERE run_id = ANY($1::uuid[]) GROUP BY run_id, seq HAVING count(*) > 1
     ) sub`,
    [runIds],
  );
  const dupActRes = await opts.adminPool.query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt FROM (
       SELECT run_id, scheduled_seq FROM chronograph.workflow_events
       WHERE run_id = ANY($1::uuid[]) AND event_type = 'ACTIVITY_COMPLETED'
       GROUP BY run_id, scheduled_seq HAVING count(*) > 1
     ) sub`,
    [runIds],
  );
  const dlqRes = await opts.adminPool.query<{ cnt: string }>(
    "SELECT count(*)::text AS cnt FROM chronograph.dead_letter_tasks WHERE run_id = ANY($1::uuid[])",
    [runIds],
  );

  const leaseTtlSeconds = Number(process.env.CHRONOGRAPH_LEASE_DURATION_MS ?? "5000") / 1_000;
  const recoveryTargetSeconds = leaseTtlSeconds + 2;
  const maxRecoverySeconds =
    recoveryTimesSec.length > 0 ? Number(Math.max(...recoveryTimesSec).toFixed(2)) : null;

  const report: B5Report = {
    suite: "B5",
    workflowsLaunched: workflowCount,
    workflowsCompleted: Number(finalRes.rows[0]?.cnt ?? "0"),
    killsInjected,
    duplicateEventSequences: Number(dupSeqRes.rows[0]?.cnt ?? "0"),
    duplicateActivityCompletions: Number(dupActRes.rows[0]?.cnt ?? "0"),
    deadLetterTasks: Number(dlqRes.rows[0]?.cnt ?? "0"),
    totalElapsedSeconds: Number(elapsedSec.toFixed(2)),
    leaseTtlSeconds,
    maxRecoverySeconds,
    recoveryTargetSeconds,
    withinRecoverySlo:
      maxRecoverySeconds !== null && maxRecoverySeconds <= recoveryTargetSeconds,
  };
  console.log(
    `  [B5] Completed ${report.workflowsCompleted}/${report.workflowsLaunched} in ${report.totalElapsedSeconds}s across ${report.killsInjected} ECS kills (maxRecovery=${report.maxRecoverySeconds ?? "unmeasured"}s <= ${report.recoveryTargetSeconds}s, dups=${report.duplicateEventSequences}, dlq=${report.deadLetterTasks})`,
  );
  return report;
}
