import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashWorkerSecret } from "@hrbn/chronograph-control-plane";
import { createPgPool } from "@hrbn/chronograph-db";
import { generateReportFromDisk, type EnvironmentProfile } from "./report.js";
import { runB1Throughput } from "./suites/b1-throughput.js";
import { runB2BloatSoak } from "./suites/b2-bloat-soak.js";
import { runB3ReplayScaling } from "./suites/b3-replay-scaling.js";
import { runB4TimerBurst } from "./suites/b4-timer-burst.js";
import { runB5ChaosFailover } from "./suites/b5-chaos-failover.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = path.resolve(__dirname, "../results");

const BENCH_TENANT_ID = "00000000-0000-4000-8000-000000000099";
const DEMO_TENANT_ID = "00000000-0000-4000-8000-000000000001";
const BENCH_WORKER_CLIENT_ID = "bench-worker-live";
const BENCH_WORKER_CLIENT_SECRET = "bench-worker-live-secret";

function saveResult(name: string, data: unknown): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const target = path.join(RESULTS_DIR, `${name}.json`);
  writeFileSync(target, JSON.stringify(data, null, 2), "utf8");
  console.log(`Saved ${target}`);
}

async function main(): Promise<void> {
  const suite = process.argv[2] ?? "b1";
  const adminUrl =
    process.env.BENCH_DATABASE_URL_ADMIN ??
    "postgres://chronograph:chronograph_master_pass@127.0.0.1:15432/chronograph";
  const apiUrl =
    process.env.BENCH_DATABASE_URL_API ??
    "postgres://chronograph_api:chronograph_api_pass@127.0.0.1:15432/chronograph";
  const controlPlaneUrl = process.env.BENCH_CONTROL_PLANE_URL ?? "http://localhost:8080";
  const flociEndpoint = process.env.FLOCI_ENDPOINT ?? "http://localhost:4566";

  const adminPool = createPgPool(adminUrl, 16);
  const apiPool = createPgPool(apiUrl, 40);

  try {
    // Capture hardware & PostgreSQL durability disclosures
    const [verRes, syncRes, sbRes, walRes] = await Promise.all([
      adminPool.query<{ version: string }>("SELECT version()"),
      adminPool.query<{ synchronous_commit: string }>("SHOW synchronous_commit"),
      adminPool.query<{ shared_buffers: string }>("SHOW shared_buffers"),
      adminPool.query<{ max_wal_size: string }>("SHOW max_wal_size"),
    ]);

    const envProfile: EnvironmentProfile = {
      collectedAt: new Date().toISOString(),
      platform: os.platform(),
      arch: os.arch(),
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      cpuCores: os.cpus().length,
      totalMemGB: Math.round(os.totalmem() / (1024 * 1024 * 1024)),
      nodeVersion: process.version,
      postgresVersion: (verRes.rows[0]?.version ?? "PostgreSQL 17").split(",")[0] ?? "PostgreSQL 17",
      synchronousCommit: syncRes.rows[0]?.synchronous_commit ?? "on",
      sharedBuffers: sbRes.rows[0]?.shared_buffers ?? "128MB",
      maxWalSize: walRes.rows[0]?.max_wal_size ?? "1GB",
    };
    saveResult("env", envProfile);

    // Ensure isolated benchmark tenant & worker client credentials exist
    await adminPool.query(
      `INSERT INTO chronograph.tenants (id, slug, webhook_secret)
       VALUES ($1, 'bench-tenant', 'bench-secret')
       ON CONFLICT (id) DO NOTHING`,
      [BENCH_TENANT_ID],
    );
    await adminPool.query(
      `INSERT INTO chronograph.worker_clients (
         client_id, tenant_id, namespace, secret_hash, allowed_queues, allowed_queue_mode
       ) VALUES ($1, $2, 'default', $3, ARRAY['bench-http', 'bench-b3', 'payments', 'default'], 'live')
       ON CONFLICT (client_id) DO UPDATE
         SET secret_hash = EXCLUDED.secret_hash,
             allowed_queues = EXCLUDED.allowed_queues`,
      [BENCH_WORKER_CLIENT_ID, BENCH_TENANT_ID, hashWorkerSecret(BENCH_WORKER_CLIENT_SECRET)],
    );

    const warmupSec = Number(process.env.BENCH_WARMUP_SEC ?? "30");
    const measureSec = Number(process.env.BENCH_MEASURE_SEC ?? "120");

    switch (suite) {
      case "b1": {
        const res = await runB1Throughput({
          apiPool,
          tenantId: BENCH_TENANT_ID,
          controlPlaneUrl,
          workerClientId: BENCH_WORKER_CLIENT_ID,
          workerClientSecret: BENCH_WORKER_CLIENT_SECRET,
          warmupSec,
          measureSec,
        });
        saveResult("b1", res);
        break;
      }
      case "b2": {
        const res = await runB2BloatSoak({
          adminPool,
          apiPool,
          tenantId: BENCH_TENANT_ID,
          mode: "soak",
          durationSeconds: Number(process.env.BENCH_B2_DURATION_SEC ?? "1800"),
          sampleIntervalSeconds: 30,
          targetTransitionsPerSec: 300,
        });
        saveResult("b2", res);
        break;
      }
      case "b2:smoke": {
        const res = await runB2BloatSoak({
          adminPool,
          apiPool,
          tenantId: BENCH_TENANT_ID,
          mode: "smoke",
          durationSeconds: Number(process.env.BENCH_B2_SMOKE_SEC ?? "120"),
          sampleIntervalSeconds: 30,
          targetTransitionsPerSec: 300,
        });
        saveResult("b2", res);
        break;
      }
      case "b3": {
        const res = await runB3ReplayScaling({
          adminPool,
          apiPool,
          tenantId: BENCH_TENANT_ID,
          controlPlaneUrl,
          workerClientId: BENCH_WORKER_CLIENT_ID,
          workerClientSecret: BENCH_WORKER_CLIENT_SECRET,
        });
        saveResult("b3", res);
        break;
      }
      case "b4": {
        const res = await runB4TimerBurst({
          adminPool,
          tenantId: BENCH_TENANT_ID,
          timerCount: Number(process.env.BENCH_B4_TIMERS ?? "10000"),
          leadTimeSeconds: Number(process.env.BENCH_B4_LEAD_SEC ?? "5"),
        });
        saveResult("b4", res);
        break;
      }
      case "b5": {
        // B5 runs against live demo-acme tenant handled by Floci ECS worker-live fleet
        const res = await runB5ChaosFailover({
          adminPool,
          tenantId: DEMO_TENANT_ID,
          flociEndpoint,
          workflowCount: Number(process.env.BENCH_B5_WORKFLOWS ?? "100"),
          killIntervalSec: Number(process.env.BENCH_B5_KILL_INTERVAL_SEC ?? "10"),
        });
        saveResult("b5", res);
        break;
      }
      default:
        throw new Error(`Unknown benchmark suite "${suite}". Use: b1 | b2 | b2:smoke | b3 | b4 | b5`);
    }

    generateReportFromDisk();
  } finally {
    await apiPool.end();
    await adminPool.end();
  }
}

main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
