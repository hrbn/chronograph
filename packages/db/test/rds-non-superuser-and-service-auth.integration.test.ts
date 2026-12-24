import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";
import {
  createPgPool,
  lookupApiKey,
  lookupOAuthClient,
  lookupWorkerClient,
  runMigrations,
  touchApiKeyLastUsed,
  withTenantTx,
} from "../src/index.js";

function withRole(connUri: string, username: string, password: string, dbName?: string): string {
  const url = new URL(connUri);
  url.username = username;
  url.password = password;
  if (dbName) {
    url.pathname = `/${dbName}`;
  }
  return url.toString();
}

describe("Managed-RDS PG17 non-superuser compatibility & 008 service auth grants", () => {
  let container: StartedPostgreSqlContainer;
  let superPool: pg.Pool;
  let rdsMasterPool: pg.Pool;
  let apiPool: pg.Pool;
  let systemPool: pg.Pool;
  let appUserPool: pg.Pool;

  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const superUrl = container.getConnectionUri();
    superPool = createPgPool(superUrl, 5);

    // Simulate managed AWS RDS PostgreSQL 17 master role: CREATEROLE + CREATEDB, NO SUPERUSER, NO BYPASSRLS
    await superPool.query(
      "CREATE ROLE rds_master LOGIN PASSWORD 'rds_master_pass' CREATEROLE CREATEDB NOBYPASSRLS NOSUPERUSER",
    );
    await superPool.query("CREATE DATABASE chronograph_rds OWNER rds_master");
    await superPool.query(
      "CREATE ROLE app_user LOGIN PASSWORD 'app_user_pass' NOBYPASSRLS NOSUPERUSER",
    );

    rdsMasterPool = createPgPool(
      withRole(superUrl, "rds_master", "rds_master_pass", "chronograph_rds"),
      5,
    );

    // Run full 001..008 migration suite strictly as non-superuser rds_master
    const applied = await runMigrations(rdsMasterPool);
    expect(applied).toContain("001_roles_and_schema.sql");
    expect(applied).toContain("008_service_auth.sql");

    // Re-running migrations must be idempotent under non-superuser rds_master
    const reapplied = await runMigrations(rdsMasterPool);
    expect(reapplied).toHaveLength(0);

    // 001_roles_and_schema.sql must create chronograph_api and chronograph_system NOLOGIN
    // with no predictable dev password until deployment explicitly configures credentials.
    const preLoginRoles = await rdsMasterPool.query<{ rolname: string; rolcanlogin: boolean }>(
      "SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ('chronograph_api', 'chronograph_system') ORDER BY rolname",
    );
    expect(preLoginRoles.rows).toEqual([
      { rolname: "chronograph_api", rolcanlogin: false },
      { rolname: "chronograph_system", rolcanlogin: false },
    ]);

    // Explicitly enable LOGIN with deployment-supplied credentials as non-superuser rds_master
    await rdsMasterPool.query(
      "ALTER ROLE chronograph_api WITH LOGIN PASSWORD 'rds_api_test_pass'",
    );
    await rdsMasterPool.query(
      "ALTER ROLE chronograph_system WITH LOGIN PASSWORD 'rds_sys_test_pass'",
    );

    // Grant app_user only USAGE on schema + EXECUTE on start_run_v1 / signal_run_v1
    await rdsMasterPool.query("GRANT USAGE ON SCHEMA chronograph TO app_user");
    await rdsMasterPool.query(
      "GRANT EXECUTE ON FUNCTION chronograph.start_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) TO app_user",
    );
    await rdsMasterPool.query(
      "GRANT EXECUTE ON FUNCTION chronograph.signal_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) TO app_user",
    );

    apiPool = createPgPool(
      withRole(superUrl, "chronograph_api", "rds_api_test_pass", "chronograph_rds"),
      5,
    );
    systemPool = createPgPool(
      withRole(superUrl, "chronograph_system", "rds_sys_test_pass", "chronograph_rds"),
      5,
    );
    appUserPool = createPgPool(
      withRole(superUrl, "app_user", "app_user_pass", "chronograph_rds"),
      5,
    );

    const aRes = await systemPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('rds-tenant-a', 'sec-a') RETURNING id",
    );
    const bRes = await systemPool.query<{ id: string }>(
      "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('rds-tenant-b', 'sec-b') RETURNING id",
    );
    tenantA = aRes.rows[0]!.id;
    tenantB = bRes.rows[0]!.id;
  }, 120_000);

  afterAll(async () => {
    await appUserPool?.end();
    await apiPool?.end();
    await systemPool?.end();
    await rdsMasterPool?.end();
    await superPool?.end();
    await container?.stop();
  });

  it("provisions chronograph_system with NOBYPASSRLS under non-superuser PG17 and still allows full system access", async () => {
    const roleInfo = await rdsMasterPool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'chronograph_system'",
    );
    expect(roleInfo.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

    // chronograph_system can query all 15 FORCE RLS tables without setting app.tenant_id
    const tables = [
      "users",
      "tenant_memberships",
      "webauthn_credentials",
      "webauthn_challenges",
      "workflow_runs",
      "workflow_events",
      "run_fork_segments",
      "pending_signals",
      "task_queue",
      "dead_letter_tasks",
      "timers",
      "approval_requests",
      "worker_clients",
      "api_keys",
      "oauth_clients",
    ];
    for (const tbl of tables) {
      const res = await systemPool.query(`SELECT count(*)::int AS cnt FROM chronograph.${tbl}`);
      expect(res.rows[0]?.cnt).toBeTypeOf("number");
    }
  });

  it("executes start_run_v1 and signal_run_v1 via least-privilege app_user with non-UUID app.tenant_id GUC without 22P02", async () => {
    const client = await appUserPool.connect();
    try {
      await client.query("BEGIN");
      // Simulate host application setting a non-UUID app.tenant_id in its own transaction
      await client.query("SELECT set_config('app.tenant_id', 'org_non_uuid_123', true)");

      const input = defaultPayloadCodec.encode({ hello: "rds" });
      const startRes = await client.query<{ run_id: string; outcome: string }>(
        "SELECT run_id, outcome FROM chronograph.start_run_v1($1, 'default', 'rds-wf', 'wf-non-uuid-1', 'default', 'idem-rds-1', $2::jsonb, NULL)",
        [tenantA, JSON.stringify(input)],
      );
      expect(startRes.rows[0]?.outcome).toBe("CREATED");
      expect(startRes.rows[0]?.run_id).toBeTruthy();

      const sigPayload = defaultPayloadCodec.encode({ ok: true });
      const sigRes = await client.query<{ signal_id: string; duplicated: boolean }>(
        "SELECT signal_id::text AS signal_id, duplicated FROM chronograph.signal_run_v1($1, 'default', 'wf-non-uuid-1', 'ready', 'sig-rds-1', $2::jsonb, NULL)",
        [tenantA, JSON.stringify(sigPayload)],
      );
      expect(sigRes.rows[0]?.duplicated).toBe(false);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  });

  it("enforces column-restricted grants excluding secret_hash on api_keys, oauth_clients, and worker_clients under FORCE RLS", async () => {
    // Insert credentials via chronograph_api inside Tenant A's RLS context
    const apiKeyId = await withTenantTx(apiPool, tenantA, async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO chronograph.api_keys (key_prefix, tenant_id, name, secret_hash, roles)
         VALUES ('chg_live_a1b2c3d4e5f6', $1, 'key-a', 'scrypt$salt$hash', ARRAY['operator'])
         RETURNING id`,
        [tenantA],
      );
      await c.query(
        `INSERT INTO chronograph.oauth_clients (client_id, tenant_id, name, secret_hash, roles)
         VALUES ('oac_tenant_a_1', $1, 'oauth-a', 'scrypt$salt$hash', ARRAY['operator'])`,
        [tenantA],
      );
      await c.query(
        `INSERT INTO chronograph.worker_clients (client_id, tenant_id, namespace, secret_hash, allowed_queues, allowed_queue_mode)
         VALUES ('wrk_tenant_a_1', $1, 'default', 'scrypt$salt$hash', ARRAY['default'], 'live')`,
        [tenantA],
      );
      return res.rows[0]!.id;
    });

    // chronograph_api MUST get permission denied when attempting to read secret_hash on any of the 3 tables
    for (const tbl of ["api_keys", "oauth_clients", "worker_clients"]) {
      await expect(
        withTenantTx(apiPool, tenantA, (c) =>
          c.query(`SELECT secret_hash FROM chronograph.${tbl}`),
        ),
      ).rejects.toThrow(/permission denied/);
    }

    // Tenant A can read non-secret columns; Tenant B sees 0 rows
    const aKeys = await withTenantTx(apiPool, tenantA, (c) =>
      c.query<{ id: string; key_prefix: string }>(
        "SELECT id, key_prefix, name, roles, expires_at, revoked_at, last_used_at, created_at FROM chronograph.api_keys",
      ),
    );
    expect(aKeys.rows.map((r) => r.id)).toContain(apiKeyId);

    const bKeys = await withTenantTx(apiPool, tenantB, (c) =>
      c.query("SELECT id FROM chronograph.api_keys"),
    );
    expect(bKeys.rows).toHaveLength(0);

    // Pre-auth SECURITY DEFINER lookups return secret_hash + lastUsedAt, and touchApiKeyLastUsed throttles to 60s
    const lookedUpKey = await lookupApiKey(apiPool, "chg_live_a1b2c3d4e5f6");
    expect(lookedUpKey?.id).toBe(apiKeyId);
    expect(lookedUpKey?.lastUsedAt).toBeNull();

    const touchedFirst = await withTenantTx(apiPool, tenantA, (c) =>
      touchApiKeyLastUsed(c, apiKeyId),
    );
    expect(touchedFirst).toBe(true);
    const touchedSecond = await withTenantTx(apiPool, tenantA, (c) =>
      touchApiKeyLastUsed(c, apiKeyId),
    );
    expect(touchedSecond).toBe(false);

    const lookedUpAfterTouch = await lookupApiKey(apiPool, "chg_live_a1b2c3d4e5f6");
    expect(lookedUpAfterTouch?.lastUsedAt).not.toBeNull();

    const oauthRec = await lookupOAuthClient(apiPool, "oac_tenant_a_1");
    expect(oauthRec?.tenantId).toBe(tenantA);
    expect(oauthRec?.revokedAt).toBeNull();

    // Soft-revoking worker_clients hides it from lookup_worker_client_v1
    const activeWorker = await lookupWorkerClient(apiPool, "wrk_tenant_a_1");
    expect(activeWorker?.clientId).toBe("wrk_tenant_a_1");

    await withTenantTx(apiPool, tenantA, (c) =>
      c.query("UPDATE chronograph.worker_clients SET revoked_at = now() WHERE client_id = $1", [
        "wrk_tenant_a_1",
      ]),
    );
    const revokedWorker = await lookupWorkerClient(apiPool, "wrk_tenant_a_1");
    expect(revokedWorker).toBeNull();
  });

  it("keeps same-tenant ON CONFLICT (tenant_id, oidc_sub) idempotent while blocking cross-tenant oidc_sub hijack (23505)", async () => {
    const first = await systemPool.query<{ id: string }>(
      `INSERT INTO chronograph.users (tenant_id, oidc_sub, email)
       VALUES ($1, 'shared-sub-1', 'user@a.local')
       ON CONFLICT (tenant_id, oidc_sub) DO UPDATE SET email = EXCLUDED.email
       RETURNING id`,
      [tenantA],
    );
    const sameTenantUpdate = await systemPool.query<{ id: string }>(
      `INSERT INTO chronograph.users (tenant_id, oidc_sub, email)
       VALUES ($1, 'shared-sub-1', 'updated@a.local')
       ON CONFLICT (tenant_id, oidc_sub) DO UPDATE SET email = EXCLUDED.email
       RETURNING id`,
      [tenantA],
    );
    expect(sameTenantUpdate.rows[0]?.id).toBe(first.rows[0]?.id);

    // Inserting the same oidc_sub into Tenant B must fail with unique_violation (23505)
    await expect(
      systemPool.query(
        `INSERT INTO chronograph.users (tenant_id, oidc_sub, email)
         VALUES ($1, 'shared-sub-1', 'hijack@b.local')
         ON CONFLICT (tenant_id, oidc_sub) DO UPDATE SET email = EXCLUDED.email`,
        [tenantB],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });
});
