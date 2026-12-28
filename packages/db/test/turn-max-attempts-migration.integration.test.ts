import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";
import { createPgPool, getMigrationsDir, runMigrations } from "../src/index.js";

const MIGRATION = "009_workflow_turn_max_attempts.sql";

describe(`${MIGRATION} (PostgreSQL 17)`, () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: pg.Pool;
  let migrationsBefore009: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    adminPool = createPgPool(container.getConnectionUri(), 5);
    migrationsBefore009 = await mkdtemp(path.join(os.tmpdir(), "chronograph-migrations-"));
    const migrationsDir = getMigrationsDir();
    await cp(migrationsDir, migrationsBefore009, {
      recursive: true,
      filter: (src) => src === migrationsDir || path.basename(src) < MIGRATION,
    });
  }, 120_000);

  afterAll(async () => {
    await adminPool?.end();
    await container?.stop();
    if (migrationsBefore009) await rm(migrationsBefore009, { recursive: true, force: true });
  });

  const startRun = async (tenantId: string, workflowId: string): Promise<string> => {
    const res = await adminPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'wf-upgrade', $2, 'q-upgrade', $2, $3::jsonb, NULL)",
      [tenantId, workflowId, JSON.stringify(defaultPayloadCodec.encode({}))],
    );
    return res.rows[0]!.run_id;
  };

  const maxAttemptsOf = async (runId: string, taskType: string): Promise<number[]> => {
    const res = await adminPool.query<{ max_attempts: number }>(
      "SELECT max_attempts FROM chronograph.task_queue WHERE run_id = $1 AND task_type = $2",
      [runId, taskType],
    );
    return res.rows.map((r) => r.max_attempts);
  };

  it("gives queued WORKFLOW_TURN rows and new ones 10 attempts, and leaves ACTIVITY rows alone", async () => {
    const applied = await runMigrations(adminPool, migrationsBefore009);
    expect(applied).not.toContain(MIGRATION);

    const tenant = await adminPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('tenant-upgrade', 'sec') RETURNING id",
    );
    const tenantId = tenant.rows[0]!.id;
    const queuedRunId = await startRun(tenantId, "wf-queued-before-upgrade");
    expect(await maxAttemptsOf(queuedRunId, "WORKFLOW_TURN")).toEqual([3]);
    await adminPool.query(
      `INSERT INTO chronograph.task_queue (
         tenant_id, namespace, queue_name, queue_mode, task_type,
         run_id, scheduled_seq, command_id, activity_name, payload_json, status, max_attempts
       ) VALUES ($1, 'default', 'q-upgrade', 'live', 'ACTIVITY',
                 $2, 2, 'root/act:0:a', 'a', '{}'::jsonb, 'PENDING', 3)`,
      [tenantId, queuedRunId],
    );

    // Run as chronograph_migrator under FORCE RLS: the UPDATE must still see the queued rows.
    expect(await runMigrations(adminPool)).toEqual([MIGRATION]);

    expect(await maxAttemptsOf(queuedRunId, "WORKFLOW_TURN")).toEqual([10]);
    expect(await maxAttemptsOf(queuedRunId, "ACTIVITY")).toEqual([3]);
    const newRunId = await startRun(tenantId, "wf-started-after-upgrade");
    expect(await maxAttemptsOf(newRunId, "WORKFLOW_TURN")).toEqual([10]);
  });
});
