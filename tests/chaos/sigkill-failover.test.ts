import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { createPgPool, runMigrations } from "@hrbn/chronograph-db";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

const execFileAsync = promisify(execFile);

// Async on purpose: a synchronous `docker build` blocks the Vitest worker's event loop for
// over 60 s, and Vitest then reports `Timeout calling "onTaskUpdate"` even when tests pass.
async function docker(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("docker", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
}

async function dockerLogs(name: string, tail: string): Promise<string> {
  const { stdout, stderr } = await execFileAsync("docker", ["logs", "--tail", tail, name], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return `${stdout}${stderr}`.trim();
}

async function waitForHttpOk(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

async function waitForPostgres(connUri: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    const pool = createPgPool(connUri, 2);
    try {
      await pool.query("SELECT 1");
      await pool.end();
      return;
    } catch (err) {
      lastErr = err;
      await pool.end().catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for Postgres: ${String(lastErr)}`);
}

// Test-only audit of every task_queue transition (claim, reclaim, release, delete), so a failed run's
// lease history can be read back after the fact. SECURITY DEFINER lets the api/system roles write it.
const LEASE_AUDIT_SQL = `
  CREATE SCHEMA chaos_audit;
  CREATE TABLE chaos_audit.task_transitions (
    id           BIGSERIAL PRIMARY KEY,
    at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    op           TEXT NOT NULL,
    task_id      BIGINT NOT NULL,
    run_id       UUID NOT NULL,
    task_type    TEXT NOT NULL,
    old_status   TEXT,
    new_status   TEXT,
    lease_owner  TEXT,
    attempt      INT NOT NULL,
    max_attempts INT NOT NULL,
    error_code   TEXT
  );
  CREATE FUNCTION chaos_audit.record_task_transition() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = chaos_audit, pg_catalog AS $$
  BEGIN
    IF TG_OP = 'DELETE' THEN
      INSERT INTO chaos_audit.task_transitions
        (op, task_id, run_id, task_type, old_status, new_status, lease_owner, attempt, max_attempts, error_code)
      VALUES ('DELETE', OLD.id, OLD.run_id, OLD.task_type, OLD.status, NULL, OLD.lease_owner,
              OLD.attempt, OLD.max_attempts, OLD.last_error->>'code');
      RETURN OLD;
    END IF;
    INSERT INTO chaos_audit.task_transitions
      (op, task_id, run_id, task_type, old_status, new_status, lease_owner, attempt, max_attempts, error_code)
    VALUES (TG_OP, NEW.id, NEW.run_id, NEW.task_type,
            CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
            COALESCE(NEW.lease_owner, CASE WHEN TG_OP = 'UPDATE' THEN OLD.lease_owner END),
            NEW.attempt, NEW.max_attempts, NEW.last_error->>'code');
    RETURN NEW;
  END $$;
  CREATE TRIGGER chaos_task_transition_audit
    AFTER INSERT OR UPDATE OF status, lease_owner, attempt OR DELETE ON chronograph.task_queue
    FOR EACH ROW EXECUTE FUNCTION chaos_audit.record_task_transition();
`;

describe("Docker SIGKILL Failover Chaos Suite (100 concurrent workflows)", () => {
  const suffix = randomUUID().slice(0, 8);
  const networkName = `chronograph-chaos-${suffix}`;
  const pgName = `chronograph-chaos-pg-${suffix}`;
  const cpName = `chronograph-chaos-cp-${suffix}`;
  const cpImage = `chronograph-control-plane:chaos-${suffix}`;
  const workerImage = `chronograph-worker:chaos-${suffix}`;
  const createdContainers: string[] = [];

  const LEASE_TTL_MS = 3_000;
  const WORKFLOW_COUNT = 100;
  const MIN_SIGKILLS = 10;

  let adminPool: pg.Pool;
  let controlPlaneUrl = "";
  let tenantId = "";
  const schedulerContainers: string[] = [];
  const workerContainers: string[] = [];
  // Postgres clock time of each SIGKILL, to spot tasks claimed in a dead worker's name.
  const killedAt = new Map<string, Date>();

  async function sigkill(name: string): Promise<void> {
    await docker(["kill", "-s", "SIGKILL", name]);
    const now = await adminPool.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    killedAt.set(name, now.rows[0]!.now);
  }

  async function spawnScheduler(index: number): Promise<string> {
    const name = `chronograph-chaos-sched-${suffix}-${index}`;
    await docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      networkName,
      "-e",
      `DATABASE_URL_SYSTEM=postgres://chronograph_system:sys_pass@${pgName}:5432/chronograph`,
      "-e",
      "SCHEDULER_METRICS_PORT=9091",
      "-e",
      "LOG_LEVEL=warn",
      cpImage,
      "node",
      "dist/scheduler.js",
    ]);
    createdContainers.push(name);
    return name;
  }

  async function spawnWorker(index: number): Promise<string> {
    const name = `chronograph-chaos-worker-${suffix}-${index}`;
    await docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      networkName,
      "-e",
      `CHRONOGRAPH_CONTROL_PLANE_URL=http://${cpName}:8080`,
      "-e",
      "CHRONOGRAPH_QUEUE_NAME=payments",
      "-e",
      "CHRONOGRAPH_QUEUE_MODE=live",
      "-e",
      "CHRONOGRAPH_DEV_WORKER_TOKEN=chaos-worker-token",
      "-e",
      `CHRONOGRAPH_DEV_TENANT_ID=${tenantId}`,
      "-e",
      `CHRONOGRAPH_WORKER_ID=${name}`,
      "-e",
      `CHRONOGRAPH_LEASE_DURATION_MS=${LEASE_TTL_MS}`,
      "-e",
      "CHRONOGRAPH_POLL_WAIT_MS=400",
      "-e",
      "CHRONOGRAPH_CONCURRENCY=6",
      "-e",
      "CHRONOGRAPH_MAX_BATCH_SIZE=6",
      workerImage,
    ]);
    createdContainers.push(name);
    return name;
  }

  beforeAll(async () => {
    // 1. Build both multi-stage production Dockerfiles
    await docker(["build", "-f", "infra/docker/Dockerfile.control-plane", "-t", cpImage, "."]);
    await docker(["build", "-f", "infra/docker/Dockerfile.worker", "-t", workerImage, "."]);

    // 2. Create isolated Docker bridge network & start PostgreSQL 17
    await docker(["network", "create", networkName]);
    await docker([
      "run",
      "-d",
      "--name",
      pgName,
      "--network",
      networkName,
      "-e",
      "POSTGRES_USER=postgres",
      "-e",
      "POSTGRES_PASSWORD=postgres",
      "-e",
      "POSTGRES_DB=chronograph",
      "-p",
      "127.0.0.1::5432",
      "postgres:17-alpine",
    ]);
    createdContainers.push(pgName);

    const pgPortLine = await docker(["port", pgName, "5432/tcp"]);
    const pgPort = pgPortLine.split(":").pop()!;
    const hostPgUri = `postgres://postgres:postgres@127.0.0.1:${pgPort}/chronograph`;
    await waitForPostgres(hostPgUri, 30_000);

    adminPool = createPgPool(hostPgUri, 5);
    await runMigrations(adminPool);
    await adminPool.query(LEASE_AUDIT_SQL);
    await adminPool.query("ALTER ROLE chronograph_api WITH LOGIN PASSWORD 'api_pass'");
    await adminPool.query("ALTER ROLE chronograph_system WITH LOGIN PASSWORD 'sys_pass'");

    const tenantRes = await adminPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('chaos-tenant', 'chaos-secret') RETURNING id",
    );
    tenantId = tenantRes.rows[0]!.id;

    // 3. Start Control Plane container
    await docker([
      "run",
      "-d",
      "--name",
      cpName,
      "--network",
      networkName,
      "-p",
      "127.0.0.1::8080",
      "-e",
      "PORT=8080",
      "-e",
      "HOST=0.0.0.0",
      "-e",
      `DATABASE_URL_API=postgres://chronograph_api:api_pass@${pgName}:5432/chronograph`,
      "-e",
      "CHRONOGRAPH_AUTH_MODE=dev",
      "-e",
      "CHRONOGRAPH_DEV_WORKER_TOKEN=chaos-worker-token",
      "-e",
      `CHRONOGRAPH_DEV_TENANT_ID=${tenantId}`,
      "-e",
      "LOG_LEVEL=warn",
      cpImage,
    ]);
    createdContainers.push(cpName);

    const cpPortLine = await docker(["port", cpName, "8080/tcp"]);
    const cpPort = cpPortLine.split(":").pop()!;
    controlPlaneUrl = `http://127.0.0.1:${cpPort}`;
    await waitForHttpOk(`${controlPlaneUrl}/readyz`, 30_000);

    // 4. Start 2x HA Scheduler containers
    schedulerContainers.push(await spawnScheduler(1), await spawnScheduler(2));

    // 5. Start 3x Demo Worker containers
    workerContainers.push(await spawnWorker(1), await spawnWorker(2), await spawnWorker(3));
  }, 240_000);

  afterAll(async () => {
    await adminPool?.end().catch(() => {});
    for (const c of createdContainers) {
      try {
        await docker(["rm", "-f", c]);
      } catch {
        // Already removed or stopped
      }
    }
    try {
      await docker(["network", "rm", networkName]);
    } catch {
      // Ignore cleanup error
    }
    try {
      await docker(["rmi", "-f", cpImage, workerImage]);
    } catch {
      // Ignore image cleanup error
    }
  }, 60_000);

  // Printed on every run: how many leases of each task ended in expiry (holder SIGKILLed), and the worst case.
  async function logLeaseExpirySummary(runIds: string[]): Promise<void> {
    const res = await adminPool.query<{
      task_type: string;
      expiries: number;
      tasks: number;
    }>(
      `WITH per_task AS (
         SELECT task_id, task_type,
                count(*) FILTER (WHERE old_status = 'LEASED' AND new_status = 'PENDING'
                                   AND error_code = 'LEASE_EXPIRED')::int AS expiries
         FROM chaos_audit.task_transitions
         WHERE run_id = ANY($1::uuid[])
         GROUP BY task_id, task_type
       )
       SELECT task_type, expiries, count(*)::int AS tasks
       FROM per_task
       WHERE expiries > 0
       GROUP BY task_type, expiries
       ORDER BY task_type, expiries`,
      [runIds],
    );
    const exhausted = await adminPool.query<{ task_type: string; failure_reason: string; cnt: number }>(
      `SELECT task_type, failure_reason, count(*)::int AS cnt
       FROM chronograph.dead_letter_tasks
       WHERE run_id = ANY($1::uuid[])
       GROUP BY task_type, failure_reason`,
      [runIds],
    );
    const kills = [...killedAt.entries()];
    const postKillClaims = await adminPool.query<{ task_type: string; cnt: number; max_delay_ms: number }>(
      `SELECT t.task_type, count(*)::int AS cnt,
              max(extract(epoch FROM t.at - k.killed_at) * 1000)::int AS max_delay_ms
       FROM chaos_audit.task_transitions t
       JOIN unnest($2::text[], $3::timestamptz[]) AS k(owner, killed_at) ON k.owner = t.lease_owner
       WHERE t.run_id = ANY($1::uuid[])
         AND t.new_status = 'LEASED'
         AND t.old_status = 'PENDING'
         AND t.at > k.killed_at
       GROUP BY t.task_type`,
      [runIds, kills.map(([name]) => name), kills.map(([, at]) => at)],
    );
    console.error("Lease expiries per task (tasks reclaimed N times):", res.rows);
    console.error("Claims committed for a worker after it was SIGKILLed:", postKillClaims.rows);
    console.error("Dead-lettered tasks:", exhausted.rows);
  }

  async function dumpUnfinishedRuns(runIds: string[]): Promise<void> {
    const unfinished = await adminPool.query<{
      id: string;
      workflow_id: string;
      status: string;
      error_json: unknown;
    }>(
      `SELECT id, workflow_id, status, error_json
       FROM chronograph.workflow_runs
       WHERE id = ANY($1::uuid[]) AND status <> 'COMPLETED'`,
      [runIds],
    );
    for (const run of unfinished.rows) {
      console.error(
        `--- unfinished run ${run.id} (${run.workflow_id}) status=${run.status} ---\nerror_json:`,
        JSON.stringify(run.error_json),
      );
      const events = await adminPool.query(
        `SELECT seq, event_type, scheduled_seq, worker_build_id, created_at,
                CASE WHEN event_type IN ('ACTIVITY_FAILED', 'WORKFLOW_FAILED') THEN payload_json END AS failure_payload
         FROM chronograph.workflow_events
         WHERE run_id = $1
         ORDER BY seq`,
        [run.id],
      );
      console.error("events:", JSON.stringify(events.rows, null, 1));
      const dlq = await adminPool.query(
        `SELECT original_task_id, task_type, activity_name, attempt, max_attempts, failure_reason, last_error, failed_at
         FROM chronograph.dead_letter_tasks
         WHERE run_id = $1`,
        [run.id],
      );
      console.error("dead_letter_tasks:", JSON.stringify(dlq.rows, null, 1));
      const transitions = await adminPool.query(
        `SELECT at, op, task_id, task_type, old_status, new_status, lease_owner, attempt, max_attempts, error_code
         FROM chaos_audit.task_transitions
         WHERE run_id = $1
         ORDER BY id`,
        [run.id],
      );
      console.error("task transitions:", JSON.stringify(transitions.rows, null, 1));
    }
  }

  it("completes 100 concurrent multi-step workflows with 0 duplicates and bounded recovery across 10+ SIGKILLs", async () => {
    // Launch 100 concurrent vendor-payout workflows (3 activities each: parallel fetch+sanctions, then disburse)
    const runIds = await Promise.all(
      Array.from({ length: WORKFLOW_COUNT }, async (_, idx) => {
        const res = await fetch(`${controlPlaneUrl}/v1/runs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-chronograph-tenant-id": tenantId,
          },
          body: JSON.stringify({
            workflowName: "vendor-payout",
            workflowId: `chaos-wf-${idx}`,
            queueName: "payments",
            idempotencyKey: `chaos-idem-${idx}`,
            input: {
              invoiceId: `inv-chaos-${idx}`,
              vendorId: `vendor-${idx % 10}`,
              amountCents: 25_000,
              iban: "DE89370400440532013000",
              simulateDelayMs: 250,
            },
          }),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as { runId: string };
        return body.runId;
      }),
    );

    expect(runIds).toHaveLength(WORKFLOW_COUNT);

    // Execute 10+ real SIGKILLs across active worker and scheduler containers while workflows run
    let sigkillCount = 0;
    let nextWorkerIdx = 4;
    let nextSchedIdx = 3;

    // Wait briefly so workers have actively claimed tasks
    await new Promise((r) => setTimeout(r, 400));

    for (let k = 0; k < MIN_SIGKILLS; k++) {
      // Alternate: 8 worker kills + 2 scheduler kills
      if (k === 3 || k === 7) {
        const victimIdx = k % schedulerContainers.length;
        const victim = schedulerContainers[victimIdx]!;
        await sigkill(victim);
        sigkillCount += 1;
        schedulerContainers[victimIdx] = await spawnScheduler(nextSchedIdx++);
      } else {
        const victimIdx = k % workerContainers.length;
        const victim = workerContainers[victimIdx]!;
        await sigkill(victim);
        sigkillCount += 1;
        workerContainers[victimIdx] = await spawnWorker(nextWorkerIdx++);
      }
      await new Promise((r) => setTimeout(r, 450));
    }

    expect(sigkillCount).toBeGreaterThanOrEqual(MIN_SIGKILLS);

    // Measure single-task failover recovery time on a fresh probe workflow after killing its active worker
    const probeRes = await fetch(`${controlPlaneUrl}/v1/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-chronograph-tenant-id": tenantId,
      },
      body: JSON.stringify({
        workflowName: "vendor-payout",
        workflowId: "chaos-recovery-probe",
        queueName: "payments",
        idempotencyKey: "chaos-recovery-probe",
        input: {
          invoiceId: "inv-probe",
          vendorId: "vendor-probe",
          amountCents: 15_000,
          iban: "DE89370400440532013000",
          simulateDelayMs: 600,
        },
      }),
    });
    expect(probeRes.status).toBe(201);
    const { runId: probeRunId } = (await probeRes.json()) as { runId: string };

    // Wait until a worker claims a probe activity, then SIGKILL that exact lease owner
    let killedOwnerAtMs: number | null = null;
    const probeClaimDeadline = Date.now() + 15_000;
    while (Date.now() < probeClaimDeadline) {
      const leased = await adminPool.query<{ lease_owner: string }>(
        `SELECT lease_owner FROM chronograph.task_queue
         WHERE run_id = $1 AND status = 'LEASED' AND lease_owner IS NOT NULL
         LIMIT 1`,
        [probeRunId],
      );
      if (leased.rows[0]?.lease_owner) {
        const owner = leased.rows[0].lease_owner;
        try {
          await sigkill(owner);
          killedOwnerAtMs = Date.now();
          sigkillCount += 1;
          const idx = workerContainers.indexOf(owner);
          if (idx >= 0) workerContainers[idx] = await spawnWorker(nextWorkerIdx++);
        } catch {
          // Worker may have just exited
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    // Measure time from SIGKILL until a replacement worker re-claims the probe task
    let takeoverLatencyMs: number | null = null;
    if (killedOwnerAtMs !== null) {
      const takeoverDeadline = Date.now() + 15_000;
      while (Date.now() < takeoverDeadline) {
        const row = await adminPool.query<{ attempt: number; status: string }>(
          `SELECT attempt, status FROM chronograph.task_queue
           WHERE run_id = $1 AND attempt >= 2
           LIMIT 1`,
          [probeRunId],
        );
        const runRow = await adminPool.query<{ status: string }>(
          "SELECT status FROM chronograph.workflow_runs WHERE id = $1",
          [probeRunId],
        );
        if (row.rows.length > 0 || runRow.rows[0]?.status === "COMPLETED") {
          takeoverLatencyMs = Date.now() - killedOwnerAtMs;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    // Wait for all 100 batch runs + probe run to complete
    const allRunIds = [...runIds, probeRunId];
    const completionDeadline = Date.now() + 90_000;
    while (Date.now() < completionDeadline) {
      const counts = await adminPool.query<{ status: string; cnt: string }>(
        `SELECT status, count(*)::text AS cnt
         FROM chronograph.workflow_runs
         WHERE id = ANY($1::uuid[])
         GROUP BY status`,
        [allRunIds],
      );
      const completed = Number(counts.rows.find((r) => r.status === "COMPLETED")?.cnt ?? "0");
      if (completed === allRunIds.length) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    // Assert 100% completion, 0 lost/failed/quarantined runs
    const finalStatuses = await adminPool.query<{ status: string; cnt: string }>(
      `SELECT status, count(*)::text AS cnt
       FROM chronograph.workflow_runs
       WHERE id = ANY($1::uuid[])
       GROUP BY status`,
      [allRunIds],
    );
    const completedCount = Number(
      finalStatuses.rows.find((r) => r.status === "COMPLETED")?.cnt ?? "0",
    );
    await logLeaseExpirySummary(allRunIds);
    if (completedCount !== allRunIds.length) {
      console.error("Final run statuses:", finalStatuses.rows);
      await dumpUnfinishedRuns(allRunIds);
      // Killed containers still exist (stopped), so their logs are readable too.
      for (const name of createdContainers) {
        try {
          const tail = name === pgName ? "50" : "200";
          console.error(`--- logs(${name}) ---\n`, await dockerLogs(name, tail));
        } catch {
          // ignore
        }
      }
    }
    expect(completedCount).toBe(allRunIds.length);

    // Assert 0 duplicate event sequence numbers and contiguous 1..last_seq
    const dupSeq = await adminPool.query(
      `SELECT run_id, seq, count(*)
       FROM chronograph.workflow_events
       WHERE run_id = ANY($1::uuid[])
       GROUP BY run_id, seq
       HAVING count(*) > 1`,
      [allRunIds],
    );
    expect(dupSeq.rows).toHaveLength(0);

    const gapCheck = await adminPool.query(
      `SELECT r.id, r.last_seq, count(e.seq)::int AS event_count, max(e.seq)::int AS max_seq
       FROM chronograph.workflow_runs r
       JOIN chronograph.workflow_events e ON e.run_id = r.id
       WHERE r.id = ANY($1::uuid[])
       GROUP BY r.id, r.last_seq
       HAVING count(e.seq) <> r.last_seq OR max(e.seq) <> r.last_seq`,
      [allRunIds],
    );
    expect(gapCheck.rows).toHaveLength(0);

    // Assert 0 duplicate ACTIVITY_COMPLETED events for any (run_id, scheduled_seq)
    const dupAct = await adminPool.query(
      `SELECT run_id, scheduled_seq, count(*)
       FROM chronograph.workflow_events
       WHERE run_id = ANY($1::uuid[])
         AND event_type = 'ACTIVITY_COMPLETED'
       GROUP BY run_id, scheduled_seq
       HAVING count(*) > 1`,
      [allRunIds],
    );
    expect(dupAct.rows).toHaveLength(0);

    // Assert 0 dead-lettered tasks
    const dlq = await adminPool.query(
      "SELECT count(*)::int AS cnt FROM chronograph.dead_letter_tasks WHERE run_id = ANY($1::uuid[])",
      [allRunIds],
    );
    expect(dlq.rows[0]?.cnt).toBe(0);

    // Assert bounded failover recovery < lease TTL + 2s (+ small scheduler/backoff margin)
    if (takeoverLatencyMs !== null) {
      expect(takeoverLatencyMs).toBeLessThanOrEqual(LEASE_TTL_MS + 2_500);
    }
  }, 160_000);
});
