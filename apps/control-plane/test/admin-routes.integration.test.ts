import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { createApiKey, createPgPool, withRoleTx } from "@hrbn/chronograph-db";
import { generateKeygenBundle, runAdminCli } from "../src/cli/admin.js";
import { loadConfig } from "../src/config.js";
import { SESSION_COOKIE_NAME, signSessionToken } from "../src/plugins/csrf-rbac.js";
import { buildControlPlaneServer } from "../src/server.js";

function withRole(connUri: string, username: string, password: string, dbName?: string): string {
  const url = new URL(connUri);
  url.username = username;
  url.password = password;
  if (dbName) url.pathname = `/${dbName}`;
  return url.toString();
}

async function execCliJson<T>(argv: string[], env: NodeJS.ProcessEnv): Promise<T> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAdminCli([...argv, "--json"], env, {
    stdout: (m) => out.push(m),
    stderr: (m) => err.push(m),
  });
  if (code !== 0) {
    throw new Error(`chronograph-admin ${argv.join(" ")} exited ${code}: ${err.join("\n")}`);
  }
  return JSON.parse(out.join("\n")) as T;
}

describe("chronograph-admin CLI day-0 bootstrap & tenant_admin /v1/admin/* HTTP routes", () => {
  let container: StartedPostgreSqlContainer;
  let superPool: pg.Pool;
  let app: FastifyInstance;
  let sysDbUrl: string;

  const ORIGIN = "http://localhost:8080";
  let sessionSecret: string;

  let tenantA: string;
  let tenantB: string;
  let adminCookieA: string;
  let operatorCookieA: string;
  let adminCookieB: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const superUrl = container.getConnectionUri();
    superPool = createPgPool(superUrl, 5);

    // Non-superuser managed-RDS master role (no SUPERUSER, no BYPASSRLS)
    await superPool.query(
      "CREATE ROLE cli_rds_master LOGIN PASSWORD 'cli_rds_pw' CREATEROLE CREATEDB NOBYPASSRLS NOSUPERUSER",
    );
    await superPool.query("CREATE DATABASE cli_admin_db OWNER cli_rds_master");
    await superPool.query("CREATE ROLE cli_app_a LOGIN PASSWORD 'cli_app_a_pw' NOBYPASSRLS");

    const adminDbUrl = withRole(superUrl, "cli_rds_master", "cli_rds_pw", "cli_admin_db");
    const apiDbUrl = withRole(superUrl, "chronograph_api", "cli_api_pw", "cli_admin_db");
    sysDbUrl = withRole(superUrl, "chronograph_system", "cli_sys_pw", "cli_admin_db");

    // Day-0 bootstrap strictly via chronograph-admin CLI (zero manual SQL!)
    const keys = generateKeygenBundle();
    sessionSecret = keys.sessionSecret;

    const migRes = await execCliJson<{ applied: string[] }>(["migrate"], {
      DATABASE_URL_ADMIN: adminDbUrl,
    });
    expect(migRes.applied).toContain("008_service_auth.sql");

    await execCliJson(["setup-roles", "--api-password", "cli_api_pw", "--system-password", "cli_sys_pw"], {
      DATABASE_URL_ADMIN: adminDbUrl,
    });

    const tA = await execCliJson<{ tenant: { id: string }; created: boolean; webhookSecret?: string }>(
      ["tenant", "create", "--slug", "acme"],
      { DATABASE_URL_SYSTEM: sysDbUrl },
    );
    expect(tA.created).toBe(true);
    expect(tA.webhookSecret).toBeTruthy();

    // Repeat `tenant create --json` without `--webhook-secret` must NOT leak existing secret
    const tARepeat = await execCliJson<Record<string, unknown>>(
      ["tenant", "create", "--slug", "acme"],
      { DATABASE_URL_SYSTEM: sysDbUrl },
    );
    expect(tARepeat.created).toBe(false);
    expect("webhookSecret" in tARepeat).toBe(false);

    const tB = await execCliJson<{ tenant: { id: string } }>(["tenant", "create", "--slug", "globex"], {
      DATABASE_URL_SYSTEM: sysDbUrl,
    });
    tenantA = tA.tenant.id;
    tenantB = tB.tenant.id;

    await execCliJson(["db-role", "pin", "--role", "cli_app_a", "--tenant-id", tenantA], {
      DATABASE_URL_ADMIN: adminDbUrl,
    });

    const adminUserA = await execCliJson<{ user: { id: string } }>(
      [
        "user",
        "upsert",
        "--tenant-id",
        tenantA,
        "--oidc-sub",
        "sub-admin-a",
        "--email",
        "admin@acme.local",
        "--roles",
        "tenant_admin,operator,viewer",
      ],
      { DATABASE_URL_SYSTEM: sysDbUrl },
    );
    const opUserA = await execCliJson<{ user: { id: string } }>(
      [
        "user",
        "upsert",
        "--tenant-id",
        tenantA,
        "--oidc-sub",
        "sub-op-a",
        "--email",
        "op@acme.local",
        "--roles",
        "operator,viewer",
      ],
      { DATABASE_URL_SYSTEM: sysDbUrl },
    );
    const adminUserB = await execCliJson<{ user: { id: string } }>(
      [
        "user",
        "upsert",
        "--tenant-id",
        tenantB,
        "--oidc-sub",
        "sub-admin-b",
        "--email",
        "admin@globex.local",
        "--roles",
        "tenant_admin",
      ],
      { DATABASE_URL_SYSTEM: sysDbUrl },
    );

    // Also verify CLI credential creation works cleanly with DATABASE_URL_SYSTEM
    const cliApiKey = await execCliJson<{ apiKey: string; record: { id: string } }>(
      ["api-key", "create", "--tenant-id", tenantA, "--name", "bootstrap-key", "--roles", "viewer"],
      { DATABASE_URL_SYSTEM: sysDbUrl },
    );
    expect(cliApiKey.apiKey).toMatch(/^chg_live_/);

    const cliOAuth = await execCliJson<{ clientSecret: string; record: { clientId: string } }>(
      ["oauth-client", "create", "--tenant-id", tenantA, "--name", "bootstrap-oauth", "--roles", "viewer"],
      { DATABASE_URL_SYSTEM: sysDbUrl },
    );
    expect(cliOAuth.record.clientId).toMatch(/^oac_/);

    const cliWorker = await execCliJson<{ clientSecret: string; record: { clientId: string } }>(
      [
        "worker-client",
        "create",
        "--tenant-id",
        tenantA,
        "--queues",
        "default",
        "--mode",
        "live",
      ],
      { DATABASE_URL_SYSTEM: sysDbUrl },
    );
    expect(cliWorker.record.clientId).toMatch(/^wrk_/);

    adminCookieA = `${SESSION_COOKIE_NAME}=${await signSessionToken(sessionSecret, {
      oidcSub: "sub-admin-a",
      userId: adminUserA.user.id,
      tenantId: tenantA,
      email: "admin@acme.local",
    })}`;
    operatorCookieA = `${SESSION_COOKIE_NAME}=${await signSessionToken(sessionSecret, {
      oidcSub: "sub-op-a",
      userId: opUserA.user.id,
      tenantId: tenantA,
      email: "op@acme.local",
    })}`;
    adminCookieB = `${SESSION_COOKIE_NAME}=${await signSessionToken(sessionSecret, {
      oidcSub: "sub-admin-b",
      userId: adminUserB.user.id,
      tenantId: tenantB,
      email: "admin@globex.local",
    })}`;

    const built = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: apiDbUrl,
        CHRONOGRAPH_AUTH_MODE: "oidc",
        CHRONOGRAPH_SESSION_SECRET: sessionSecret,
        CHRONOGRAPH_JWT_ACTIVE_KEY: keys.jwtActiveKeyPem,
        WEBAUTHN_ORIGIN: ORIGIN,
        LOG_LEVEL: "silent",
      }),
    });
    app = built.app;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await superPool?.end();
    await container?.stop();
  });

  const csrfHeaders = (cookie: string) => ({
    cookie,
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
  });

  it("denies non-tenant_admin roles (403) on all 11 /v1/admin/* endpoints", async () => {
    for (const [method, url, payload] of [
      ["GET", "/v1/admin/api-keys", undefined],
      ["POST", "/v1/admin/api-keys", { name: "x", roles: ["viewer"] }],
      ["DELETE", "/v1/admin/api-keys/00000000-0000-4000-8000-000000000001", undefined],
      ["GET", "/v1/admin/oauth-clients", undefined],
      ["POST", "/v1/admin/oauth-clients", { name: "x", roles: ["viewer"] }],
      ["DELETE", "/v1/admin/oauth-clients/oac_0000000000000000", undefined],
      ["GET", "/v1/admin/worker-clients", undefined],
      ["POST", "/v1/admin/worker-clients", { allowedQueues: ["default"], allowedQueueMode: "live" }],
      ["DELETE", "/v1/admin/worker-clients/wrk_0000000000000000", undefined],
      ["GET", "/v1/admin/users", undefined],
      ["POST", "/v1/admin/users", { oidcSub: "s", email: "s@a.local", roles: ["viewer"] }],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: csrfHeaders(operatorCookieA),
        ...(payload !== undefined ? { payload } : {}),
      });
      expect(res.statusCode).toBe(403);
    }
  });

  it("manages API keys, OAuth2 clients, and worker clients end-to-end with RLS isolation and live auth verification", async () => {
    // 1. Create API key via HTTP, verify plaintext returned once and NOT in GET list, authenticate, then revoke
    const createKeyRes = await app.inject({
      method: "POST",
      url: "/v1/admin/api-keys",
      headers: csrfHeaders(adminCookieA),
      payload: { name: "http-ci-key", roles: ["operator"] },
    });
    expect(createKeyRes.statusCode).toBe(201);
    const { secret: apiKey, apiKey: keyRec } = createKeyRes.json<{
      secret: string;
      apiKey: { id: string; keyPrefix: string; revokedAt: string | null };
    }>();
    expect(apiKey).toMatch(/^chg_live_/);

    // Key immediately works for /v1/runs
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/runs",
          headers: { authorization: `Bearer ${apiKey}` },
        })
      ).statusCode,
    ).toBe(200);

    // GET list returns metadata only (zero secretHash/secret) and Tenant B sees 0 of Tenant A's keys
    const listKeysA = await app.inject({
      method: "GET",
      url: "/v1/admin/api-keys",
      headers: { cookie: adminCookieA },
    });
    expect(listKeysA.statusCode).toBe(200);
    expect(listKeysA.body).not.toContain("secretHash");
    expect(listKeysA.body).not.toContain("secret_hash");
    expect(listKeysA.body).not.toContain(apiKey);

    const listKeysB = await app.inject({
      method: "GET",
      url: "/v1/admin/api-keys",
      headers: { cookie: adminCookieB },
    });
    expect(listKeysB.json<{ apiKeys: unknown[] }>().apiKeys).toHaveLength(0);

    // Tenant B cannot revoke Tenant A's key (404)
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/admin/api-keys/${keyRec.id}`,
          headers: csrfHeaders(adminCookieB),
        })
      ).statusCode,
    ).toBe(404);

    // Tenant A revokes -> key immediately fails with 401
    const delKeyRes = await app.inject({
      method: "DELETE",
      url: `/v1/admin/api-keys/${keyRec.id}`,
      headers: csrfHeaders(adminCookieA),
    });
    expect(delKeyRes.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/runs",
          headers: { authorization: `Bearer ${apiKey}` },
        })
      ).statusCode,
    ).toBe(401);

    // 2. Create OAuth2 client via HTTP -> exchange token -> revoke -> token exchange fails 401
    const createOAuthRes = await app.inject({
      method: "POST",
      url: "/v1/admin/oauth-clients",
      headers: csrfHeaders(adminCookieA),
      payload: { name: "http-oauth", roles: ["operator"] },
    });
    expect(createOAuthRes.statusCode).toBe(201);
    const { clientSecret: oauthSecret, oauthClient } = createOAuthRes.json<{
      clientSecret: string;
      oauthClient: { clientId: string };
    }>();
    expect(oauthClient.clientId).toMatch(/^oac_/);

    const tokOk = await app.inject({
      method: "POST",
      url: "/v1/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: `grant_type=client_credentials&client_id=${oauthClient.clientId}&client_secret=${oauthSecret}`,
    });
    expect(tokOk.statusCode).toBe(200);

    // GET list returns metadata only (zero secretHash/secret) and Tenant B sees 0 of Tenant A's OAuth clients
    const listOAuthA = await app.inject({
      method: "GET",
      url: "/v1/admin/oauth-clients",
      headers: { cookie: adminCookieA },
    });
    expect(listOAuthA.statusCode).toBe(200);
    expect(listOAuthA.body).not.toContain("secretHash");
    expect(listOAuthA.body).not.toContain("secret_hash");
    expect(listOAuthA.body).not.toContain(oauthSecret);
    const listOAuthB = await app.inject({
      method: "GET",
      url: "/v1/admin/oauth-clients",
      headers: { cookie: adminCookieB },
    });
    expect(listOAuthB.json<{ oauthClients: unknown[] }>().oauthClients).toHaveLength(0);

    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/admin/oauth-clients/${oauthClient.clientId}`,
          headers: csrfHeaders(adminCookieA),
        })
      ).statusCode,
    ).toBe(200);

    const tokRevoked = await app.inject({
      method: "POST",
      url: "/v1/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: `grant_type=client_credentials&client_id=${oauthClient.clientId}&client_secret=${oauthSecret}`,
    });
    expect(tokRevoked.statusCode).toBe(401);

    // 3. Create Worker client via HTTP -> exchange worker JWT -> revoke -> worker auth fails 401
    const createWrkRes = await app.inject({
      method: "POST",
      url: "/v1/admin/worker-clients",
      headers: csrfHeaders(adminCookieA),
      payload: { allowedQueues: ["billing"], allowedQueueMode: "live" },
    });
    expect(createWrkRes.statusCode).toBe(201);
    const { clientSecret: wrkSecret, workerClient } = createWrkRes.json<{
      clientSecret: string;
      workerClient: { clientId: string };
    }>();
    expect(workerClient.clientId).toMatch(/^wrk_/);

    const wrkTokOk = await app.inject({
      method: "POST",
      url: "/v1/worker/auth/token",
      payload: { clientId: workerClient.clientId, clientSecret: wrkSecret, workerBuildId: "v1" },
    });
    expect(wrkTokOk.statusCode).toBe(200);

    // GET list returns metadata only (zero secretHash/secret) and Tenant B sees 0 of Tenant A's worker clients
    const listWrkA = await app.inject({
      method: "GET",
      url: "/v1/admin/worker-clients",
      headers: { cookie: adminCookieA },
    });
    expect(listWrkA.statusCode).toBe(200);
    expect(listWrkA.body).not.toContain("secretHash");
    expect(listWrkA.body).not.toContain("secret_hash");
    expect(listWrkA.body).not.toContain(wrkSecret);
    const listWrkB = await app.inject({
      method: "GET",
      url: "/v1/admin/worker-clients",
      headers: { cookie: adminCookieB },
    });
    expect(listWrkB.json<{ workerClients: unknown[] }>().workerClients).toHaveLength(0);

    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/admin/worker-clients/${workerClient.clientId}`,
          headers: csrfHeaders(adminCookieA),
        })
      ).statusCode,
    ).toBe(200);

    const wrkTokRevoked = await app.inject({
      method: "POST",
      url: "/v1/worker/auth/token",
      payload: { clientId: workerClient.clientId, clientSecret: wrkSecret, workerBuildId: "v1" },
    });
    expect(wrkTokRevoked.statusCode).toBe(401);
  });

  it("upserts tenant users idempotently and returns 409 Conflict on cross-tenant oidc_sub hijack attempts", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: "/v1/admin/users",
      headers: csrfHeaders(adminCookieA),
      payload: {
        oidcSub: "sub-new-member-a",
        email: "member@acme.local",
        roles: ["viewer", "operator"],
      },
    });
    expect(createRes.statusCode).toBe(200);
    const createdUser = createRes.json<{ user: { id: string; roles: string[] } }>().user;
    expect(createdUser.roles).toEqual(["operator", "viewer"]);

    // Second POST for the same oidcSub within Tenant A is idempotent (preserves id, replaces email & roles)
    const updateRes = await app.inject({
      method: "POST",
      url: "/v1/admin/users",
      headers: csrfHeaders(adminCookieA),
      payload: {
        oidcSub: "sub-new-member-a",
        email: "member-updated@acme.local",
        roles: ["viewer"],
      },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json<{ user: { id: string; email: string; roles: string[] } }>().user).toMatchObject({
      id: createdUser.id,
      email: "member-updated@acme.local",
      roles: ["viewer"],
    });

    // Tenant B attempting to register Tenant A's oidc_sub MUST get 409 Conflict
    const hijackRes = await app.inject({
      method: "POST",
      url: "/v1/admin/users",
      headers: csrfHeaders(adminCookieB),
      payload: {
        oidcSub: "sub-new-member-a",
        email: "hijack@globex.local",
        roles: ["tenant_admin"],
      },
    });
    expect(hijackRes.statusCode).toBe(409);

    // Tenant A listing users sees only Tenant A's users; Tenant B sees only Tenant B's users
    const listA = await app.inject({
      method: "GET",
      url: "/v1/admin/users",
      headers: { cookie: adminCookieA },
    });
    const listB = await app.inject({
      method: "GET",
      url: "/v1/admin/users",
      headers: { cookie: adminCookieB },
    });
    expect(listA.json<{ users: Array<{ oidcSub: string }> }>().users.some((u) => u.oidcSub === "sub-new-member-a")).toBe(true);
    expect(listB.json<{ users: Array<{ oidcSub: string }> }>().users.some((u) => u.oidcSub === "sub-new-member-a")).toBe(false);
  });

  it("validates and normalizes ISO-8601 expiresAt timestamps on POST /v1/admin/api-keys and labels expired keys in CLI listing", async () => {
    for (const invalidExpiresAt of [
      "2030",
      "2030-02-31T00:00:00Z",
      "2030-01-01T00:00:00",
      "2020-01-01T00:00:00Z",
    ]) {
      const badRes = await app.inject({
        method: "POST",
        url: "/v1/admin/api-keys",
        headers: csrfHeaders(adminCookieA),
        payload: {
          name: "bad-exp-key",
          roles: ["viewer"],
          expiresAt: invalidExpiresAt,
        },
      });
      expect(badRes.statusCode).toBe(400);
    }

    const okRes = await app.inject({
      method: "POST",
      url: "/v1/admin/api-keys",
      headers: csrfHeaders(adminCookieA),
      payload: {
        name: "offset-exp-key",
        roles: ["viewer"],
        expiresAt: "2030-01-01T02:00:00+02:00",
      },
    });
    expect(okRes.statusCode).toBe(201);
    expect(okRes.json<{ apiKey: { expiresAt: string } }>().apiKey.expiresAt).toBe(
      "2030-01-01T00:00:00.000Z",
    );

    // Insert an already-expired API key and verify human-readable CLI `api-key list` labels it EXPIRED(...)
    const sysPool = createPgPool(sysDbUrl, 2);
    try {
      const expired = await withRoleTx(sysPool, "chronograph_system", (c) =>
        createApiKey(c, {
          tenantId: tenantA,
          name: "already-expired-key",
          roles: ["viewer"],
          expiresAt: "2020-01-01T00:00:00.000Z",
        }),
      );
      const out: string[] = [];
      const err: string[] = [];
      const code = await runAdminCli(
        ["api-key", "list", "--tenant-id", tenantA],
        { DATABASE_URL_SYSTEM: sysDbUrl },
        { stdout: (m) => out.push(m), stderr: (m) => err.push(m) },
      );
      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const expiredLine = out
        .join("\n")
        .split("\n")
        .find((line) => line.includes(expired.record.id));
      expect(expiredLine).toBeDefined();
      expect(expiredLine).toContain("EXPIRED(2020-01-01T00:00:00.000Z)");
      expect(expiredLine).not.toContain("ACTIVE");
    } finally {
      await sysPool.end();
    }
  });
});
