import { randomUUID } from "node:crypto";
import type pg from "pg";
import { replayWorkflowTurn, type ActivityDescriptor, type WorkflowContext } from "@hrbn/chronograph-core";
import { listRunEvents, startWorkflowRun, withTenantTx } from "@hrbn/chronograph-db";
import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";
import { createClientCredentialsAuthProvider, HttpWorkerTransport } from "@hrbn/chronograph-worker";
import { percentile } from "./b1-throughput.js";

export interface B3DepthResult {
  steps: number;
  totalEvents: number;
  iterations: number;
  dbFetchP50Ms: number;
  dbFetchP95Ms: number;
  httpFetchP50Ms?: number;
  httpFetchP95Ms?: number;
  jsReplayP50Ms: number;
  jsReplayP95Ms: number;
  totalP95Ms: number;
}

export interface B3Report {
  suite: "B3";
  depths: B3DepthResult[];
}

const noopStep: ActivityDescriptor<number, number> = { name: "noop-step" };

async function seedSyntheticHistory(
  adminPool: pg.Pool,
  tenantId: string,
  steps: number,
): Promise<{ runId: string; totalEvents: number }> {
  const wfId = `bench-b3-${steps}-${randomUUID().slice(0, 8)}`;
  const startInput = defaultPayloadCodec.encode({ steps });
  const startRes = await startWorkflowRun(adminPool, {
    tenantId,
    namespace: "default",
    workflowName: "bench-replay",
    workflowId: wfId,
    queueName: "bench-b3",
    idempotencyKey: `idem-${wfId}`,
    input: startInput,
  });
  const runId = startRes.runId!;

  const encodedVal = JSON.stringify(defaultPayloadCodec.encode(1));
  const chunkSize = 500;
  let seq = 1;
  for (let start = 0; start < steps; start += chunkSize) {
    const end = Math.min(steps, start + chunkSize);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    let p = 1;
    for (let i = start; i < end; i++) {
      const cmdId = `root/act:${i}:noop-step`;
      const schedSeq = ++seq;
      placeholders.push(`($${p++},$${p++},$${p++},'ACTIVITY_SCHEDULED',$${p++},NULL,'bench-v1',$${p++}::jsonb)`);
      values.push(
        runId,
        schedSeq,
        tenantId,
        cmdId,
        JSON.stringify({ activityName: "noop-step", queueName: "bench-b3", input: JSON.parse(encodedVal) }),
      );

      const compSeq = ++seq;
      placeholders.push(`($${p++},$${p++},$${p++},'ACTIVITY_COMPLETED',$${p++},$${p++},'bench-v1',$${p++}::jsonb)`);
      values.push(
        runId,
        compSeq,
        tenantId,
        cmdId,
        schedSeq,
        JSON.stringify({ activityName: "noop-step", output: JSON.parse(encodedVal) }),
      );
    }
    await adminPool.query(
      `INSERT INTO chronograph.workflow_events (run_id, seq, tenant_id, event_type, command_id, scheduled_seq, worker_build_id, payload_json)
       VALUES ${placeholders.join(",")}`,
      values,
    );
  }
  await adminPool.query("UPDATE chronograph.workflow_runs SET last_seq = $2 WHERE id = $1", [runId, seq]);
  return { runId, totalEvents: seq };
}

export async function runB3ReplayScaling(opts: {
  adminPool: pg.Pool;
  apiPool: pg.Pool;
  tenantId: string;
  controlPlaneUrl?: string;
  workerClientId?: string;
  workerClientSecret?: string;
}): Promise<B3Report> {
  const stepCounts = [10, 100, 1_000, 5_000];
  const depths: B3DepthResult[] = [];

  let authProvider: ReturnType<typeof createClientCredentialsAuthProvider> | null = null;
  let httpTransport: HttpWorkerTransport | null = null;
  if (opts.controlPlaneUrl && opts.workerClientId && opts.workerClientSecret) {
    authProvider = createClientCredentialsAuthProvider({
      baseUrl: opts.controlPlaneUrl,
      clientId: opts.workerClientId,
      clientSecret: opts.workerClientSecret,
      workerBuildId: "bench-b3-v1",
    });
    httpTransport = new HttpWorkerTransport({
      baseUrl: opts.controlPlaneUrl,
      getHeaders: () => authProvider!.getHeaders(),
    });
  }

  try {
    for (const steps of stepCounts) {
      console.log(`  [B3] Seeding & measuring replay depth steps=${steps}...`);
      const { runId, totalEvents } = await seedSyntheticHistory(opts.adminPool, opts.tenantId, steps);
      const iterations = steps >= 5_000 ? 5 : 15;
      const dbSamples: number[] = [];
      const httpSamples: number[] = [];
      const jsSamples: number[] = [];
      const totalSamples: number[] = [];

      const workflowRun = async (ctx: WorkflowContext) => {
        let sum = 0;
        for (let i = 0; i < steps; i++) {
          sum += await ctx.activity(noopStep, i);
        }
        return sum;
      };

      for (let it = 0; it < iterations; it++) {
        const t0 = performance.now();
        const history = await withTenantTx(opts.apiPool, opts.tenantId, (c) => listRunEvents(c, runId));
        const t1 = performance.now();

        if (httpTransport) {
          const th0 = performance.now();
          await httpTransport.getRunEvents(runId);
          httpSamples.push(performance.now() - th0);
        }

        const tj0 = performance.now();
        const result = await replayWorkflowTurn({
          workflowRun,
          input: { steps },
          history,
          workerBuildId: "bench-v1",
          maxMicrotaskTicks: 25_000,
        });
        const tj1 = performance.now();
        if (result.kind !== "COMPLETE") {
          throw new Error(`Expected COMPLETE replay at steps=${steps}, got ${result.kind}`);
        }
        dbSamples.push(t1 - t0);
        jsSamples.push(tj1 - tj0);
        totalSamples.push((t1 - t0) + (tj1 - tj0));
      }

      dbSamples.sort((a, b) => a - b);
      httpSamples.sort((a, b) => a - b);
      jsSamples.sort((a, b) => a - b);
      totalSamples.sort((a, b) => a - b);

      const row: B3DepthResult = {
        steps,
        totalEvents,
        iterations,
        dbFetchP50Ms: percentile(dbSamples, 50),
        dbFetchP95Ms: percentile(dbSamples, 95),
        ...(httpSamples.length > 0
          ? {
              httpFetchP50Ms: percentile(httpSamples, 50),
              httpFetchP95Ms: percentile(httpSamples, 95),
            }
          : {}),
        jsReplayP50Ms: percentile(jsSamples, 50),
        jsReplayP95Ms: percentile(jsSamples, 95),
        totalP95Ms: percentile(totalSamples, 95),
      };
      depths.push(row);
      console.log(
        `    steps=${steps} (${totalEvents} events): db_fetch_p95=${row.dbFetchP95Ms}ms${row.httpFetchP95Ms !== undefined ? ` http_fetch_p95=${row.httpFetchP95Ms}ms` : ""} js_replay_p95=${row.jsReplayP95Ms}ms total_p95=${row.totalP95Ms}ms`,
      );
    }

    return { suite: "B3", depths };
  } finally {
    await httpTransport?.close();
    authProvider?.stop();
  }
}
