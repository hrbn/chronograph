import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { AdminValidationError } from "@hrbn/chronograph-protocol";
import {
  createApiKey,
  createOAuthClient,
  createPgPool,
  createWorkerClient,
  generateApiKeyMaterial,
  hashClientSecret,
  hashClientSecretSync,
  listApiKeys,
  listOAuthClients,
  listTenantUsers,
  listWorkerClients,
  lookupApiKey,
  lookupOAuthClient,
  lookupWorkerClient,
  pinDbRoleToTenant,
  revokeApiKey,
  revokeOAuthClient,
  revokeWorkerClient,
  rotateTenantWebhookSecret,
  runMigrations,
  seedWorkerClient,
  setupDatabaseRoles,
  unpinDbRole,
  upsertTenant,
  upsertTenantUser,
  verifyClientSecret,
  withRoleTx,
  withTenantTx,
} from "../src/index.js";

function withRole(connUri: string, username: string, password: string, dbName?: string): string {
  const url = new URL(connUri);
  url.username = username;
  url.password = password;
  if (dbName) url.pathname = `/${dbName}`;
  return url.toString();
}

describe("@hrbn/chronograph-db admin repository (non-superuser PG17, column-restricted grants & RLS)", () => {
  let container: StartedPostgreSqlContainer;
  let superUrl: string;
  let superPool: pg.Pool;
  let rdsAdminPool: pg.Pool;
  let apiPool: pg.Pool;
  let systemPool: pg.Pool;

  let tenantA: string;
  let tenantB: string;

  async function readStoredWebhookSecret(tenantId: string): Promise<string | null> {
    const res = await systemPool.query<{ webhook_secret: string | null }>(
      "SELECT webhook_secret FROM chronograph.tenants WHERE id = $1",
      [tenantId],
    );
    return res.rows[0]?.webhook_secret ?? null;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    superUrl = container.getConnectionUri();
    superPool = createPgPool(superUrl, 5);

    await superPool.query(
      "CREATE ROLE rds_admin LOGIN PASSWORD 'rds_admin_pw' CREATEROLE CREATEDB NOBYPASSRLS NOSUPERUSER",
    );
    await superPool.query("CREATE DATABASE admin_repo_db OWNER rds_admin");
    await superPool.query(
      "CREATE ROLE app_tenant_a LOGIN PASSWORD 'app_a_pw' NOBYPASSRLS NOSUPERUSER",
    );

    rdsAdminPool = createPgPool(withRole(superUrl, "rds_admin", "rds_admin_pw", "admin_repo_db"), 5);
    await runMigrations(rdsAdminPool);
    await setupDatabaseRoles(rdsAdminPool, {
      apiPassword: "api_admin_test_pw",
      systemPassword: "sys_admin_test_pw",
    });

    apiPool = createPgPool(
      withRole(superUrl, "chronograph_api", "api_admin_test_pw", "admin_repo_db"),
      5,
    );
    systemPool = createPgPool(
      withRole(superUrl, "chronograph_system", "sys_admin_test_pw", "admin_repo_db"),
      5,
    );

    // Provision two tenants via non-superuser rdsAdminPool (uses withRoleTx chronograph_system)
    const a = await upsertTenant(rdsAdminPool, { slug: "admin-tenant-a" });
    const b = await upsertTenant(rdsAdminPool, { slug: "admin-tenant-b" });
    tenantA = a.tenant.id;
    tenantB = b.tenant.id;
    expect(a.created).toBe(true);
    expect(a.webhookSecret).toBeTruthy();

    // Idempotent upsert by slug without webhookSecret preserves DB secret AND does not re-disclose it
    const aAgain = await upsertTenant(rdsAdminPool, { slug: "admin-tenant-a" });
    expect(aAgain.tenant.id).toBe(tenantA);
    expect(aAgain.created).toBe(false);
    expect(aAgain.webhookSecret).toBeNull();
    expect(await readStoredWebhookSecret(tenantA)).toBe(a.webhookSecret);

    // Repeating upsert by explicit ID without webhookSecret also preserves DB secret without re-disclosing
    const aById = await upsertTenant(rdsAdminPool, { id: tenantA, slug: "admin-tenant-a" });
    expect(aById.created).toBe(false);
    expect(aById.webhookSecret).toBeNull();
    expect(await readStoredWebhookSecret(tenantA)).toBe(a.webhookSecret);

    // Explicit webhookSecret DOES overwrite on conflict (by slug)
    const aExplicit = await upsertTenant(rdsAdminPool, {
      slug: "admin-tenant-a",
      webhookSecret: "explicit-updated-secret",
    });
    expect(aExplicit.created).toBe(false);
    expect(aExplicit.webhookSecret).toBe("explicit-updated-secret");
    expect(await readStoredWebhookSecret(tenantA)).toBe("explicit-updated-secret");
  }, 120_000);

  afterAll(async () => {
    await apiPool?.end();
    await systemPool?.end();
    await rdsAdminPool?.end();
    await superPool?.end();
    await container?.stop();
  });

  it("pins and unpins db_role_tenants idempotently using DATABASE_URL_ADMIN", async () => {
    const pinned1 = await pinDbRoleToTenant(rdsAdminPool, {
      roleName: "app_tenant_a",
      tenantId: tenantA,
    });
    expect(pinned1).toEqual({ roleName: "app_tenant_a", tenantId: tenantA });

    // Re-pinning the same role is idempotent and updates tenant_id cleanly
    const pinned2 = await pinDbRoleToTenant(rdsAdminPool, {
      roleName: "app_tenant_a",
      tenantId: tenantB,
    });
    expect(pinned2).toEqual({ roleName: "app_tenant_a", tenantId: tenantB });
    await pinDbRoleToTenant(rdsAdminPool, { roleName: "app_tenant_a", tenantId: tenantA });

    const check = await systemPool.query<{ tenant_id: string }>(
      "SELECT tenant_id FROM chronograph.db_role_tenants WHERE role_name = 'app_tenant_a'",
    );
    expect(check.rows[0]?.tenant_id).toBe(tenantA);

    expect(await unpinDbRole(rdsAdminPool, "app_tenant_a")).toBe(true);
    expect(await unpinDbRole(rdsAdminPool, "app_tenant_a")).toBe(false);
  });

  it("rotates tenant webhook secrets and manages users/roles with cross-tenant oidc_sub 23505 protection", async () => {
    const rotated = await rotateTenantWebhookSecret(systemPool, tenantA, "rotated-webhook-sec");
    expect(rotated).toEqual({ tenantId: tenantA, webhookSecret: "rotated-webhook-sec" });

    // Upsert user in Tenant A via chronograph_api under FORCE RLS
    const u1 = await withTenantTx(apiPool, tenantA, (c) =>
      upsertTenantUser(c, {
        tenantId: tenantA,
        oidcSub: "oidc-admin-u1",
        email: "u1@a.local",
        roles: ["operator", "viewer"],
      }),
    );
    expect(u1.roles).toEqual(["operator", "viewer"]);

    // Same-tenant upsert replaces roles cleanly
    const u1Updated = await withTenantTx(apiPool, tenantA, (c) =>
      upsertTenantUser(c, {
        tenantId: tenantA,
        oidcSub: "oidc-admin-u1",
        email: "u1-new@a.local",
        roles: ["tenant_admin"],
      }),
    );
    expect(u1Updated.id).toBe(u1.id);
    expect(u1Updated.email).toBe("u1-new@a.local");
    expect(u1Updated.roles).toEqual(["tenant_admin"]);

    // Cross-tenant hijack of the same oidc_sub raises PostgreSQL 23505
    await expect(
      withTenantTx(apiPool, tenantB, (c) =>
        upsertTenantUser(c, {
          tenantId: tenantB,
          oidcSub: "oidc-admin-u1",
          email: "hijack@b.local",
          roles: ["tenant_admin"],
        }),
      ),
    ).rejects.toMatchObject({ code: "23505" });

    const aUsers = await withTenantTx(apiPool, tenantA, (c) => listTenantUsers(c, tenantA));
    const bUsers = await withTenantTx(apiPool, tenantB, (c) => listTenantUsers(c, tenantB));
    expect(aUsers.map((u) => u.id)).toContain(u1.id);
    expect(bUsers).toHaveLength(0);
  });

  it("enforces PostgreSQL FORCE RLS on reads, revocations, and writes independently of WHERE tenant_id filters", async () => {
    // Create active credentials in Tenant A
    const activeKeyA = await withTenantTx(apiPool, tenantA, (c) =>
      createApiKey(c, { tenantId: tenantA, name: "rls-key-a", roles: ["operator"] }),
    );
    const activeOAuthA = await withTenantTx(apiPool, tenantA, (c) =>
      createOAuthClient(c, { tenantId: tenantA, name: "rls-oauth-a", roles: ["operator"] }),
    );
    const activeWorkerA = await withTenantTx(apiPool, tenantA, (c) =>
      createWorkerClient(c, {
        tenantId: tenantA,
        allowedQueues: ["payments"],
        allowedQueueMode: "live",
      }),
    );

    // Inside a Tenant B transaction (app.tenant_id = tenantB), passing tenantA as the query arg
    // MUST still return 0 rows / null strictly because of PostgreSQL FORCE RLS (not WHERE filtering).
    await withTenantTx(apiPool, tenantB, async (c) => {
      expect(await listApiKeys(c, tenantA)).toHaveLength(0);
      expect(await listOAuthClients(c, tenantA)).toHaveLength(0);
      expect(await listWorkerClients(c, tenantA)).toHaveLength(0);
      expect(await listTenantUsers(c, tenantA)).toHaveLength(0);

      // Raw SELECT with NO WHERE clause must also see 0 rows from Tenant A
      const rawKeys = await c.query<{ id: string }>("SELECT id FROM chronograph.api_keys");
      expect(rawKeys.rows).toHaveLength(0);

      // Cross-tenant revoke passing Tenant A's tenantId + keyId must be blocked by RLS USING policy
      expect(await revokeApiKey(c, tenantA, activeKeyA.record.id)).toBeNull();
      expect(await revokeOAuthClient(c, tenantA, activeOAuthA.record.clientId)).toBeNull();
      expect(await revokeWorkerClient(c, tenantA, activeWorkerA.record.clientId)).toBeNull();
    });

    // Cross-tenant INSERT passing tenantA inside Tenant B's tx MUST fail RLS WITH CHECK (42501)
    await expect(
      withTenantTx(apiPool, tenantB, (c) =>
        createApiKey(c, { tenantId: tenantA, name: "cross-tenant-insert", roles: ["viewer"] }),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Confirm Tenant A's credentials are still active (unrevoked)
    expect((await lookupApiKey(apiPool, activeKeyA.record.keyPrefix))?.revokedAt).toBeNull();
    expect((await lookupOAuthClient(apiPool, activeOAuthA.record.clientId))?.revokedAt).toBeNull();
    expect(await lookupWorkerClient(apiPool, activeWorkerA.record.clientId)).not.toBeNull();

    // Clean up by revoking within Tenant A
    expect(
      (await withTenantTx(apiPool, tenantA, (c) => revokeApiKey(c, tenantA, activeKeyA.record.id)))
        ?.revokedAt,
    ).not.toBeNull();
    expect(
      (
        await withTenantTx(apiPool, tenantA, (c) =>
          revokeOAuthClient(c, tenantA, activeOAuthA.record.clientId),
        )
      )?.revokedAt,
    ).not.toBeNull();
    expect(
      (
        await withTenantTx(apiPool, tenantA, (c) =>
          revokeWorkerClient(c, tenantA, activeWorkerA.record.clientId),
        )
      )?.revokedAt,
    ).not.toBeNull();
  });

  it("creates, lists, and soft-revokes credentials under column-restricted grants and seeds demo worker idempotently", async () => {
    // 1. API keys
    const createdKey = await withTenantTx(apiPool, tenantA, (c) =>
      createApiKey(c, { tenantId: tenantA, name: "ci-key", roles: ["operator"] }),
    );
    expect(createdKey.apiKey).toMatch(/^chg_live_[0-9a-f]{12}_[0-9a-f]{48}$/);

    const aKeys = await withTenantTx(apiPool, tenantA, (c) => listApiKeys(c, tenantA));
    expect(aKeys.map((k) => k.id)).toContain(createdKey.record.id);

    const revokedKey = await withTenantTx(apiPool, tenantA, (c) =>
      revokeApiKey(c, tenantA, createdKey.record.id),
    );
    expect(revokedKey?.revokedAt).not.toBeNull();
    // Soft revocation is idempotent (keeps original revoked_at)
    const revokedAgain = await withTenantTx(apiPool, tenantA, (c) =>
      revokeApiKey(c, tenantA, createdKey.record.id),
    );
    expect(revokedAgain?.revokedAt).toBe(revokedKey?.revokedAt);
    expect((await lookupApiKey(apiPool, createdKey.record.keyPrefix))?.revokedAt).not.toBeNull();

    // 2. OAuth2 clients
    const createdOAuth = await withTenantTx(apiPool, tenantA, (c) =>
      createOAuthClient(c, { tenantId: tenantA, name: "ci-oauth", roles: ["operator", "viewer"] }),
    );
    expect(createdOAuth.record.clientId).toMatch(/^oac_[0-9a-f]{16}$/);
    expect(
      (await withTenantTx(apiPool, tenantA, (c) => listOAuthClients(c, tenantA))).some(
        (o) => o.clientId === createdOAuth.record.clientId,
      ),
    ).toBe(true);

    const revokedOAuth = await withTenantTx(apiPool, tenantA, (c) =>
      revokeOAuthClient(c, tenantA, createdOAuth.record.clientId),
    );
    expect(revokedOAuth?.revokedAt).not.toBeNull();
    expect((await lookupOAuthClient(apiPool, createdOAuth.record.clientId))?.revokedAt).not.toBeNull();

    // 3. Worker clients + idempotent seedWorkerClient with cross-tenant guard
    const createdWorker = await withTenantTx(apiPool, tenantA, (c) =>
      createWorkerClient(c, {
        tenantId: tenantA,
        allowedQueues: ["payments"],
        allowedQueueMode: "live",
      }),
    );
    expect(createdWorker.record.clientId).toMatch(/^wrk_[0-9a-f]{16}$/);
    expect((await lookupWorkerClient(apiPool, createdWorker.record.clientId))?.clientId).toBe(
      createdWorker.record.clientId,
    );

    const revokedWorker = await withTenantTx(apiPool, tenantA, (c) =>
      revokeWorkerClient(c, tenantA, createdWorker.record.clientId),
    );
    expect(revokedWorker?.revokedAt).not.toBeNull();
    expect(await lookupWorkerClient(apiPool, createdWorker.record.clientId)).toBeNull();

    // seedWorkerClient works idempotently for the same tenant (including updating queues & clearing revoked_at)
    const seeded1 = await seedWorkerClient(rdsAdminPool, {
      clientId: "seed-wrk-1",
      tenantId: tenantA,
      allowedQueues: ["default"],
      allowedQueueMode: "live",
      clientSecret: "seed-sec-1",
    });
    expect(seeded1.clientId).toBe("seed-wrk-1");

    await withTenantTx(apiPool, tenantA, (c) => revokeWorkerClient(c, tenantA, "seed-wrk-1"));
    expect(await lookupWorkerClient(apiPool, "seed-wrk-1")).toBeNull();

    const seeded2 = await seedWorkerClient(rdsAdminPool, {
      clientId: "seed-wrk-1",
      tenantId: tenantA,
      namespace: "custom-ns",
      allowedQueues: ["default", "payments"],
      allowedQueueMode: "live",
      clientSecret: "seed-sec-2",
    });
    expect(seeded2.namespace).toBe("custom-ns");
    expect(seeded2.allowedQueues).toEqual(["default", "payments"]);
    expect(seeded2.revokedAt).toBeNull();

    await expect(
      seedWorkerClient(rdsAdminPool, {
        clientId: "seed-wrk-1",
        tenantId: tenantB,
        allowedQueues: ["default"],
        allowedQueueMode: "live",
        clientSecret: "hijack-sec",
      }),
    ).rejects.toBeInstanceOf(AdminValidationError);

    // Verify withRoleTx("chronograph_system") works cleanly on non-superuser rdsAdminPool
    const countViaAdmin = await withRoleTx(rdsAdminPool, "chronograph_system", async (c) => {
      const r = await c.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM chronograph.api_keys");
      return r.rows[0]!.cnt;
    });
    expect(countViaAdmin).toBeGreaterThanOrEqual(1);
  });

  it("covers typed validation errors, scrypt secret helpers, atomic role setup, and rollback branches", async () => {
    // Validation errors throw typed AdminValidationError
    await expect(
      setupDatabaseRoles(rdsAdminPool, { apiPassword: "", systemPassword: "x" }),
    ).rejects.toBeInstanceOf(AdminValidationError);
    await expect(
      setupDatabaseRoles(rdsAdminPool, { apiPassword: "a\0b", systemPassword: "x" }),
    ).rejects.toBeInstanceOf(AdminValidationError);
    await expect(
      pinDbRoleToTenant(rdsAdminPool, { roleName: "   ", tenantId: tenantA }),
    ).rejects.toBeInstanceOf(AdminValidationError);

    // Explicit tenant UUID upsert + null webhookSecret + rotateTenantWebhookSecret default & not-found
    const fixedId = "00000000-0000-4000-8000-000000000099";
    const explicitTenant = await upsertTenant(rdsAdminPool, {
      id: fixedId,
      slug: "explicit-tenant",
      webhookSecret: null,
    });
    expect(explicitTenant.tenant.id).toBe(fixedId);
    expect(explicitTenant.created).toBe(true);
    expect(explicitTenant.webhookSecret).toBeNull();

    const autoRotated = await rotateTenantWebhookSecret(systemPool, fixedId);
    expect(autoRotated?.webhookSecret).toMatch(/^[0-9a-f]{48}$/);

    // Repeating explicit-ID upsert without webhookSecret preserves DB secret without re-disclosing
    const preservedById = await upsertTenant(rdsAdminPool, {
      id: fixedId,
      slug: "explicit-tenant-renamed",
    });
    expect(preservedById.created).toBe(false);
    expect(preservedById.tenant.slug).toBe("explicit-tenant-renamed");
    expect(preservedById.webhookSecret).toBeNull();
    expect(await readStoredWebhookSecret(fixedId)).toBe(autoRotated?.webhookSecret);

    // Single-source-of-truth scrypt helpers (async, sync, and verify edge cases)
    const asyncHashPromise = hashClientSecret("async-test-secret");
    expect(asyncHashPromise).toBeInstanceOf(Promise);
    const asyncHash = await asyncHashPromise;
    expect(asyncHash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(await verifyClientSecret("async-test-secret", asyncHash)).toBe(true);
    expect(await verifyClientSecret("wrong-secret", asyncHash)).toBe(false);

    const syncHash = hashClientSecretSync("sync-test-secret");
    expect(await verifyClientSecret("sync-test-secret", syncHash)).toBe(true);
    expect(await verifyClientSecret("x", "not-a-valid-hash")).toBe(false);
    expect(await verifyClientSecret("x", "scrypt$salt$zzzz")).toBe(false);
    expect(await verifyClientSecret("x", "scrypt$salt$abc")).toBe(false);

    const mat = await generateApiKeyMaterial();
    expect(mat.secretHash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(await verifyClientSecret(mat.secret, mat.secretHash)).toBe(true);

    // Atomic setupDatabaseRoles: invalid second password rejects before mutating chronograph_api
    await expect(
      setupDatabaseRoles(rdsAdminPool, {
        apiPassword: "would_break_api_if_not_atomic",
        systemPassword: "bad\0system_pw",
      }),
    ).rejects.toBeInstanceOf(AdminValidationError);
    const verifyPool = createPgPool(
      withRole(superUrl, "chronograph_api", "api_admin_test_pw", "admin_repo_db"),
      1,
    );
    try {
      const ping = await verifyPool.query<{ ok: number }>("SELECT 1 AS ok");
      expect(ping.rows[0]?.ok).toBe(1);
    } finally {
      await verifyPool.end();
    }

    // setupDatabaseRoles SQL rollback branch when executed by non-CREATEROLE role
    await expect(
      setupDatabaseRoles(apiPool, { apiPassword: "a", systemPassword: "b" }),
    ).rejects.toThrow();

    const missingRotated = await rotateTenantWebhookSecret(
      systemPool,
      "00000000-0000-4000-8000-000000000098",
    );
    expect(missingRotated).toBeNull();

    // User validation & append-roles (replaceRoles: false)
    await expect(
      withTenantTx(apiPool, tenantA, (c) =>
        upsertTenantUser(c, { tenantId: tenantA, oidcSub: "bad-r1", email: "b@a.local", roles: [] }),
      ),
    ).rejects.toBeInstanceOf(AdminValidationError);
    await expect(
      withTenantTx(apiPool, tenantA, (c) =>
        upsertTenantUser(c, {
          tenantId: tenantA,
          oidcSub: "bad-r2",
          email: "b@a.local",
          roles: ["superadmin"],
        }),
      ),
    ).rejects.toBeInstanceOf(AdminValidationError);

    const appended = await withTenantTx(apiPool, tenantA, (c) =>
      upsertTenantUser(c, {
        tenantId: tenantA,
        oidcSub: "oidc-admin-u1",
        email: "u1-new@a.local",
        roles: ["finance_approver"],
        replaceRoles: false,
      }),
    );
    expect(appended.roles).toEqual(["finance_approver", "tenant_admin"]);

    // createApiKey with Date and ISO string expiresAt, plus not-found revokes & queue validation
    const expDate = new Date(Date.now() + 3_600_000);
    const kDate = await withTenantTx(apiPool, tenantA, (c) =>
      createApiKey(c, { tenantId: tenantA, name: "date-key", roles: ["viewer"], expiresAt: expDate }),
    );
    expect(kDate.record.expiresAt).toBe(expDate.toISOString());

    const kStr = await withTenantTx(apiPool, tenantA, (c) =>
      createApiKey(c, {
        tenantId: tenantA,
        name: "str-key",
        roles: ["viewer"],
        expiresAt: expDate.toISOString(),
      }),
    );
    expect(kStr.record.expiresAt).toBe(expDate.toISOString());

    expect(
      await withTenantTx(apiPool, tenantA, (c) => revokeOAuthClient(c, tenantA, "oac_missing")),
    ).toBeNull();

    await expect(
      withTenantTx(apiPool, tenantA, (c) =>
        createWorkerClient(c, {
          tenantId: tenantA,
          allowedQueues: ["  "],
          allowedQueueMode: "live",
        }),
      ),
    ).rejects.toBeInstanceOf(AdminValidationError);

    await expect(
      seedWorkerClient(rdsAdminPool, {
        clientId: "empty-q-wrk",
        tenantId: tenantA,
        allowedQueues: [],
        allowedQueueMode: "live",
        clientSecret: "sec",
      }),
    ).rejects.toBeInstanceOf(AdminValidationError);

    const customWorker = await withTenantTx(apiPool, tenantA, (c) =>
      createWorkerClient(c, {
        tenantId: tenantA,
        namespace: "custom-ns",
        allowedQueues: ["q1"],
        allowedQueueMode: "shadow",
      }),
    );
    expect(customWorker.record.namespace).toBe("custom-ns");
    expect(
      await withTenantTx(apiPool, tenantA, (c) => revokeWorkerClient(c, tenantA, "wrk_missing")),
    ).toBeNull();

    // Rollback & invalid-role paths for withRoleTx
    await expect(
      withRoleTx(rdsAdminPool, "chronograph_system", async (c) => {
        await c.query("SELECT * FROM chronograph.nonexistent_table_xyz");
      }),
    ).rejects.toThrow();
    await expect(
      withRoleTx(rdsAdminPool, "postgres" as "chronograph_system", async () => "nope"),
    ).rejects.toThrow(/Unsupported session role/);
    await expect(
      pinDbRoleToTenant(rdsAdminPool, {
        roleName: "app_bad_tenant",
        tenantId: "00000000-0000-4000-8000-000000000097",
      }),
    ).rejects.toThrow();
  });
});
