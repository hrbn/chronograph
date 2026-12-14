import { randomUUID } from "node:crypto";
import type pg from "pg";
import { sweepDueTimersBatch } from "@hrbn/chronograph-db";
import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";
import { percentile } from "./b1-throughput.js";

export interface B4Report {
  suite: "B4";
  timersArmed: number;
  leadTimeSeconds: number;
  sweeperConcurrency: number;
  drainDurationSeconds: number;
  timersPerSec: number;
  fireLagP50Ms: number;
  fireLagP95Ms: number;
  fireLagP99Ms: number;
}

export async function runB4TimerBurst(opts: {
  adminPool: pg.Pool;
  tenantId: string;
  timerCount?: number;
  leadTimeSeconds?: number;
}): Promise<B4Report> {
  const timerCount = opts.timerCount ?? 10_000;
  const leadSec = opts.leadTimeSeconds ?? 5;
  const sweeperConcurrency = 2;
  const batchTag = randomUUID().slice(0, 8);
  const inputJson = JSON.stringify(defaultPayloadCodec.encode({ b4: batchTag }));

  console.log(`  [B4] Arming ${timerCount} timers with ${leadSec}s lead time...`);
  const fireAt = new Date(Date.now() + leadSec * 1_000);

  // Bulk-create timerCount suspended runs + 10,000 armed SLEEP timers targeting exact same fireAt
  const chunkSize = 500;
  const runIds: string[] = [];
  for (let offset = 0; offset < timerCount; offset += chunkSize) {
    const count = Math.min(chunkSize, timerCount - offset);
    const runVals: unknown[] = [];
    const runPh: string[] = [];
    let p = 1;
    for (let i = 0; i < count; i++) {
      runPh.push(`($${p++},$${p++},'default','bench-timer','bench-b4','SUSPENDED',2,$${p++}::jsonb)`);
      runVals.push(`b4-${batchTag}-${offset + i}`, opts.tenantId, inputJson);
    }
    const insRuns = await opts.adminPool.query<{ id: string }>(
      `INSERT INTO chronograph.workflow_runs (workflow_id, tenant_id, namespace, workflow_name, queue_name, status, last_seq, input_json)
       VALUES ${runPh.join(",")}
       RETURNING id`,
      runVals,
    );
    const ids = insRuns.rows.map((r) => r.id);
    runIds.push(...ids);

    const timerVals: unknown[] = [];
    const timerPh: string[] = [];
    let tp = 1;
    for (const rid of ids) {
      timerPh.push(`($${tp++},$${tp++},2,'root/sleep:0:burst','SLEEP',$${tp++})`);
      timerVals.push(opts.tenantId, rid, fireAt.toISOString());
    }
    await opts.adminPool.query(
      `INSERT INTO chronograph.timers (tenant_id, run_id, scheduled_seq, command_id, kind, fire_at)
       VALUES ${timerPh.join(",")}`,
      timerVals,
    );
  }

  // Wait until fireAt arrives
  const waitMs = Math.max(0, fireAt.getTime() - Date.now());
  if (waitMs > 0) {
    console.log(`  [B4] Waiting ${(waitMs / 1000).toFixed(2)}s for simultaneous fireAt...`);
    await new Promise((r) => setTimeout(r, waitMs));
  }

  const drainStartMs = performance.now();
  let totalFired = 0;

  // Run 2 concurrent lock-order-safe sweepers (0ms delay on full batches) until all 10,000 timers drain
  const runSweeper = async () => {
    while (totalFired < timerCount) {
      const res = await sweepDueTimersBatch(opts.adminPool, 100);
      totalFired += res.firedCount;
      if (res.candidateCount === 0) {
        const rem = await opts.adminPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM chronograph.timers
           WHERE run_id = ANY($1::uuid[]) AND fired_at IS NULL`,
          [runIds],
        );
        if (Number(rem.rows[0]?.cnt ?? "0") === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  };

  await Promise.all(Array.from({ length: sweeperConcurrency }, () => runSweeper()));
  const drainSec = (performance.now() - drainStartMs) / 1000;

  const lagRes = await opts.adminPool.query<{ lag_ms: number }>(
    `SELECT EXTRACT(EPOCH FROM (fired_at - fire_at)) * 1000.0 AS lag_ms
     FROM chronograph.timers
     WHERE run_id = ANY($1::uuid[]) AND fired_at IS NOT NULL
     ORDER BY lag_ms ASC`,
    [runIds],
  );
  const lags = lagRes.rows.map((r) => Math.max(0, Number(r.lag_ms)));

  const report: B4Report = {
    suite: "B4",
    timersArmed: timerCount,
    leadTimeSeconds: leadSec,
    sweeperConcurrency,
    drainDurationSeconds: Number(drainSec.toFixed(2)),
    timersPerSec: Number((timerCount / drainSec).toFixed(1)),
    fireLagP50Ms: percentile(lags, 50),
    fireLagP95Ms: percentile(lags, 95),
    fireLagP99Ms: percentile(lags, 99),
  };
  console.log(
    `  [B4] Drained ${timerCount} timers in ${report.drainDurationSeconds}s (${report.timersPerSec}/s, p95_lag=${report.fireLagP95Ms}ms, p99_lag=${report.fireLagP99Ms}ms)`,
  );
  return report;
}
