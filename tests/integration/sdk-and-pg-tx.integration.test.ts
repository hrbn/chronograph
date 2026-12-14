import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { z } from "zod";
import { createPgPool, runMigrations } from "@hrbn/chronograph-db";
import { defineWorkflow } from "@hrbn/chronograph-sdk";
import { fromPg, signalWorkflowInTx, startWorkflowInTx } from "@hrbn/chronograph-sdk/pg-tx";

describe("@hrbn/chronograph-sdk/pg-tx atomic transactional triggering", () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let tenantId: string;

  const payoutWorkflow = defineWorkflow({
    name: "vendor-payout",
    queue: "payments",
    input: z.object({ invoiceId: z.string(), amountCents: z.number().int().positive() }),
    async run() {
      return { ok: true };
    },
  });

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    pool = createPgPool(container.getConnectionUri(), 5);
    await runMigrations(pool);
    await pool.query("CREATE TABLE app_invoices (id TEXT PRIMARY KEY, status TEXT NOT NULL)");
    const t = await pool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug) VALUES ('tx-test') RETURNING id",
    );
    tenantId = t.rows[0]!.id;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it("commits domain mutation and workflow start atomically, and leaves zero rows on rollback", async () => {
    // 1. Rollback case: both invoice insert and workflow start roll back together
    const c1 = await pool.connect();
    try {
      await c1.query("BEGIN");
      await c1.query("INSERT INTO app_invoices (id, status) VALUES ('inv-rb', 'QUEUED')");
      const started = await startWorkflowInTx(
        payoutWorkflow,
        { invoiceId: "inv-rb", amountCents: 10_000 },
        { tx: fromPg(c1), tenantId, workflowId: "wf-rb", idempotencyKey: "idem-rb" },
      );
      expect(started.outcome).toBe("CREATED");
      await c1.query("ROLLBACK");
    } finally {
      c1.release();
    }

    const rbRuns = await pool.query("SELECT id FROM chronograph.workflow_runs WHERE workflow_id = 'wf-rb'");
    expect(rbRuns.rows).toHaveLength(0);

    // 2. Commit case + lock-free signal inside caller transaction
    const c2 = await pool.connect();
    try {
      await c2.query("BEGIN");
      await c2.query("INSERT INTO app_invoices (id, status) VALUES ('inv-ok', 'QUEUED')");
      const started = await startWorkflowInTx(
        payoutWorkflow,
        { invoiceId: "inv-ok", amountCents: 25_000 },
        { tx: fromPg(c2), tenantId, workflowId: "wf-ok", idempotencyKey: "idem-ok" },
      );
      expect(started.outcome).toBe("CREATED");

      const sig = await signalWorkflowInTx("wf-ok", "bank-confirmed", { ref: "ACH-1" }, {
        tx: fromPg(c2),
        tenantId,
        idempotencyKey: "sig-ok-1",
      });
      expect(sig.duplicated).toBe(false);
      await c2.query("COMMIT");
    } finally {
      c2.release();
    }

    const okRuns = await pool.query("SELECT queue_name FROM chronograph.workflow_runs WHERE workflow_id = 'wf-ok'");
    expect(okRuns.rows[0]?.queue_name).toBe("payments");
    const okSigs = await pool.query("SELECT id FROM chronograph.pending_signals WHERE workflow_id = 'wf-ok'");
    expect(okSigs.rows).toHaveLength(1);
  });
});
