import { randomBytes } from "node:crypto";
import pg from "pg";
import {
  AdminValidationError,
  TENANT_ROLES,
  type QueueMode,
  type TenantRole,
} from "@hrbn/chronograph-protocol";
import { withRoleTx, withSystemTx } from "../client.js";
import { hashClientSecret } from "../secrets.js";

const VALID_ROLE_SET = new Set<string>(TENANT_ROLES);

function normalizeTenantRoles(roles: readonly string[]): TenantRole[] {
  const deduped = [...new Set(roles)];
  if (deduped.length === 0) {
    throw new AdminValidationError("At least one tenant role is required");
  }
  for (const role of deduped) {
    if (!VALID_ROLE_SET.has(role)) {
      throw new AdminValidationError(`Invalid tenant role: ${role}`);
    }
  }
  return deduped as TenantRole[];
}

function normalizeWorkerClientConfig(opts: {
  namespace?: string | undefined;
  allowedQueues: readonly string[];
}): { namespace: string; queues: string[] } {
  const queues = [...new Set(opts.allowedQueues.map((q) => q.trim()).filter(Boolean))];
  if (queues.length === 0) {
    throw new AdminValidationError("At least one allowed queue is required");
  }
  return {
    namespace: opts.namespace?.trim() || "default",
    queues,
  };
}

function escapePasswordLiteral(value: string): string {
  if (value.includes("\0")) {
    throw new AdminValidationError("SQL credential value must not contain NUL bytes");
  }
  return pg.escapeLiteral(value);
}

export function generateSecretToken(): string {
  return randomBytes(24).toString("hex");
}

export function generateWorkerClientId(): string {
  return `wrk_${randomBytes(8).toString("hex")}`;
}

export function generateOAuthClientId(): string {
  return `oac_${randomBytes(8).toString("hex")}`;
}

export async function generateApiKeyMaterial(): Promise<{
  apiKey: string;
  keyPrefix: string;
  secret: string;
  secretHash: string;
}> {
  const keyPrefix = `chg_live_${randomBytes(6).toString("hex")}`;
  const secret = generateSecretToken();
  return {
    apiKey: `${keyPrefix}_${secret}`,
    keyPrefix,
    secret,
    secretHash: await hashClientSecret(secret),
  };
}

/**
 * Enables LOGIN and sets credentials for `chronograph_api` and `chronograph_system` atomically.
 * Must be executed with `DATABASE_URL_ADMIN` (the role that created those roles).
 */
export async function setupDatabaseRoles(
  adminPool: pg.Pool,
  opts: { apiPassword: string; systemPassword: string },
): Promise<void> {
  if (!opts.apiPassword || !opts.systemPassword) {
    throw new AdminValidationError("Both apiPassword and systemPassword must be non-empty");
  }
  // Validate and escape both credentials BEFORE opening a transaction so invalid input
  // never partially mutates one role.
  const apiPasswordSql = escapePasswordLiteral(opts.apiPassword);
  const systemPasswordSql = escapePasswordLiteral(opts.systemPassword);

  await withSystemTx(adminPool, async (client) => {
    await client.query(`ALTER ROLE chronograph_api WITH LOGIN PASSWORD ${apiPasswordSql}`);
    await client.query(`ALTER ROLE chronograph_system WITH LOGIN PASSWORD ${systemPasswordSql}`);
  });
}

/**
 * Pins a PostgreSQL application role to a single tenant in `chronograph.db_role_tenants`.
 * Must be executed with `DATABASE_URL_ADMIN` (exempt from `chronograph_system` because
 * `db_role_tenants` is owned by `chronograph_migrator` with SELECT-only for system).
 */
export async function pinDbRoleToTenant(
  adminPool: pg.Pool,
  opts: { roleName: string; tenantId: string },
): Promise<{ roleName: string; tenantId: string }> {
  if (!opts.roleName.trim()) {
    throw new AdminValidationError("roleName is required");
  }
  return withRoleTx(adminPool, "chronograph_migrator", async (client) => {
    await client.query(
      `INSERT INTO chronograph.db_role_tenants (role_name, tenant_id)
       VALUES ($1, $2)
       ON CONFLICT (role_name) DO UPDATE SET tenant_id = EXCLUDED.tenant_id`,
      [opts.roleName, opts.tenantId],
    );
    return { roleName: opts.roleName, tenantId: opts.tenantId };
  });
}

export async function unpinDbRole(adminPool: pg.Pool, roleName: string): Promise<boolean> {
  return withRoleTx(adminPool, "chronograph_migrator", async (client) => {
    const res = await client.query(
      "DELETE FROM chronograph.db_role_tenants WHERE role_name = $1",
      [roleName],
    );
    return (res.rowCount ?? 0) > 0;
  });
}

export interface TenantRecord {
  id: string;
  slug: string;
  createdAt: string;
}

interface TenantUpsertRow {
  id: string;
  slug: string;
  webhook_secret: string | null;
  created_at: Date;
  created: boolean;
}

/**
 * Idempotently creates or updates a tenant. When `webhookSecret` is omitted on an existing
 * tenant, the stored secret is preserved and `webhookSecret` is returned as `null` so
 * existing secrets are never re-disclosed on repeat runs.
 */
export async function upsertTenant(
  pool: pg.Pool,
  opts: { id?: string; slug: string; webhookSecret?: string | null },
): Promise<{ tenant: TenantRecord; webhookSecret: string | null; created: boolean }> {
  const hasExplicitWebhookSecret = opts.webhookSecret !== undefined;
  const insertWebhookSecret = hasExplicitWebhookSecret ? opts.webhookSecret : generateSecretToken();

  return withRoleTx(pool, "chronograph_system", async (client) => {
    const res = opts.id
      ? await client.query<TenantUpsertRow>(
          `INSERT INTO chronograph.tenants (id, slug, webhook_secret)
           VALUES ($1, $2, $3)
           ON CONFLICT (id) DO UPDATE
             SET slug = EXCLUDED.slug,
                 webhook_secret = CASE
                   WHEN $4::boolean THEN EXCLUDED.webhook_secret
                   ELSE chronograph.tenants.webhook_secret
                 END
           RETURNING id, slug, webhook_secret, created_at, (xmax = 0) AS created`,
          [opts.id, opts.slug, insertWebhookSecret, hasExplicitWebhookSecret],
        )
      : await client.query<TenantUpsertRow>(
          `INSERT INTO chronograph.tenants (slug, webhook_secret)
           VALUES ($1, $2)
           ON CONFLICT (slug) DO UPDATE
             SET webhook_secret = CASE
                   WHEN $3::boolean THEN EXCLUDED.webhook_secret
                   ELSE chronograph.tenants.webhook_secret
                 END
           RETURNING id, slug, webhook_secret, created_at, (xmax = 0) AS created`,
          [opts.slug, insertWebhookSecret, hasExplicitWebhookSecret],
        );
    const row = res.rows[0]!;
    return {
      tenant: { id: row.id, slug: row.slug, createdAt: row.created_at.toISOString() },
      webhookSecret: row.created || hasExplicitWebhookSecret ? row.webhook_secret : null,
      created: row.created,
    };
  });
}

export async function rotateTenantWebhookSecret(
  pool: pg.Pool,
  tenantId: string,
  newSecret = generateSecretToken(),
): Promise<{ tenantId: string; webhookSecret: string } | null> {
  return withRoleTx(pool, "chronograph_system", async (client) => {
    const res = await client.query<{ id: string }>(
      "UPDATE chronograph.tenants SET webhook_secret = $2 WHERE id = $1 RETURNING id",
      [tenantId, newSecret],
    );
    if (!res.rows[0]) return null;
    return { tenantId: res.rows[0].id, webhookSecret: newSecret };
  });
}

export interface TenantUserRecord {
  id: string;
  tenantId: string;
  oidcSub: string;
  email: string;
  roles: TenantRole[];
  createdAt: string;
}

/**
 * Upserts a user within a tenant via `ON CONFLICT (tenant_id, oidc_sub)` (never `ON CONFLICT (oidc_sub)`),
 * so same-tenant updates are idempotent while cross-tenant `oidc_sub` collisions deterministically raise `23505`.
 */
export async function upsertTenantUser(
  client: pg.PoolClient,
  opts: {
    tenantId: string;
    oidcSub: string;
    email: string;
    roles: readonly string[];
    replaceRoles?: boolean;
  },
): Promise<TenantUserRecord> {
  const validRoles = normalizeTenantRoles(opts.roles);
  const replaceRoles = opts.replaceRoles ?? true;

  const userRes = await client.query<{
    id: string;
    tenant_id: string;
    oidc_sub: string;
    email: string;
    created_at: Date;
  }>(
    `INSERT INTO chronograph.users (tenant_id, oidc_sub, email)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, oidc_sub) DO UPDATE SET email = EXCLUDED.email
     RETURNING id, tenant_id, oidc_sub, email, created_at`,
    [opts.tenantId, opts.oidcSub, opts.email],
  );
  const user = userRes.rows[0]!;

  if (replaceRoles) {
    await client.query(
      `DELETE FROM chronograph.tenant_memberships
       WHERE user_id = $1 AND tenant_id = $2 AND NOT (role = ANY($3::text[]))`,
      [user.id, opts.tenantId, validRoles],
    );
  }
  for (const role of validRoles) {
    await client.query(
      `INSERT INTO chronograph.tenant_memberships (user_id, tenant_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [user.id, opts.tenantId, role],
    );
  }

  const roleRes = await client.query<{ role: TenantRole }>(
    `SELECT role FROM chronograph.tenant_memberships
     WHERE user_id = $1 AND tenant_id = $2
     ORDER BY role ASC`,
    [user.id, opts.tenantId],
  );

  return {
    id: user.id,
    tenantId: user.tenant_id,
    oidcSub: user.oidc_sub,
    email: user.email,
    roles: roleRes.rows.map((r) => r.role),
    createdAt: user.created_at.toISOString(),
  };
}

export async function listTenantUsers(
  client: pg.PoolClient,
  tenantId: string,
): Promise<TenantUserRecord[]> {
  const res = await client.query<{
    id: string;
    tenant_id: string;
    oidc_sub: string;
    email: string;
    roles: TenantRole[] | null;
    created_at: Date;
  }>(
    `SELECT u.id, u.tenant_id, u.oidc_sub, u.email, u.created_at,
            COALESCE(
              array_agg(tm.role ORDER BY tm.role) FILTER (WHERE tm.role IS NOT NULL),
              ARRAY[]::text[]
            ) AS roles
     FROM chronograph.users u
     LEFT JOIN chronograph.tenant_memberships tm
       ON tm.user_id = u.id AND tm.tenant_id = u.tenant_id
     WHERE u.tenant_id = $1
     GROUP BY u.id
     ORDER BY u.created_at DESC`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    tenantId: r.tenant_id,
    oidcSub: r.oidc_sub,
    email: r.email,
    roles: r.roles ?? [],
    createdAt: r.created_at.toISOString(),
  }));
}

export interface ApiKeyRecord {
  id: string;
  keyPrefix: string;
  tenantId: string;
  name: string;
  roles: TenantRole[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

interface ApiKeyRow {
  id: string;
  key_prefix: string;
  tenant_id: string;
  name: string;
  roles: TenantRole[];
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
}

const API_KEY_COLUMNS =
  "id, key_prefix, tenant_id, name, roles, expires_at, revoked_at, last_used_at, created_at";

function toApiKeyRecord(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    keyPrefix: row.key_prefix,
    tenantId: row.tenant_id,
    name: row.name,
    roles: row.roles,
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
    lastUsedAt: row.last_used_at ? row.last_used_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

export async function createApiKey(
  client: pg.PoolClient,
  opts: {
    tenantId: string;
    name: string;
    roles: readonly string[];
    expiresAt?: Date | string | null;
  },
): Promise<{ record: ApiKeyRecord; apiKey: string }> {
  const validRoles = normalizeTenantRoles(opts.roles);
  const material = await generateApiKeyMaterial();
  const expiresAt =
    opts.expiresAt instanceof Date ? opts.expiresAt.toISOString() : (opts.expiresAt ?? null);

  const res = await client.query<ApiKeyRow>(
    `INSERT INTO chronograph.api_keys (key_prefix, tenant_id, name, secret_hash, roles, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${API_KEY_COLUMNS}`,
    [material.keyPrefix, opts.tenantId, opts.name, material.secretHash, validRoles, expiresAt],
  );
  return {
    apiKey: material.apiKey,
    record: toApiKeyRecord(res.rows[0]!),
  };
}

export async function listApiKeys(
  client: pg.PoolClient,
  tenantId: string,
): Promise<ApiKeyRecord[]> {
  const res = await client.query<ApiKeyRow>(
    `SELECT ${API_KEY_COLUMNS}
     FROM chronograph.api_keys
     WHERE tenant_id = $1
     ORDER BY created_at DESC`,
    [tenantId],
  );
  return res.rows.map(toApiKeyRecord);
}

export async function revokeApiKey(
  client: pg.PoolClient,
  tenantId: string,
  keyId: string,
): Promise<ApiKeyRecord | null> {
  const res = await client.query<ApiKeyRow>(
    `UPDATE chronograph.api_keys
     SET revoked_at = COALESCE(revoked_at, now())
     WHERE tenant_id = $1 AND id = $2
     RETURNING ${API_KEY_COLUMNS}`,
    [tenantId, keyId],
  );
  return res.rows[0] ? toApiKeyRecord(res.rows[0]) : null;
}

export interface OAuthClientRecord {
  clientId: string;
  tenantId: string;
  name: string;
  roles: TenantRole[];
  revokedAt: string | null;
  createdAt: string;
}

interface OAuthClientRow {
  client_id: string;
  tenant_id: string;
  name: string;
  roles: TenantRole[];
  revoked_at: Date | null;
  created_at: Date;
}

const OAUTH_CLIENT_COLUMNS = "client_id, tenant_id, name, roles, revoked_at, created_at";

function toOAuthClientRecord(row: OAuthClientRow): OAuthClientRecord {
  return {
    clientId: row.client_id,
    tenantId: row.tenant_id,
    name: row.name,
    roles: row.roles,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

export async function createOAuthClient(
  client: pg.PoolClient,
  opts: {
    tenantId: string;
    name: string;
    roles: readonly string[];
  },
): Promise<{ record: OAuthClientRecord; clientSecret: string }> {
  const validRoles = normalizeTenantRoles(opts.roles);
  const clientId = generateOAuthClientId();
  const clientSecret = generateSecretToken();
  const secretHash = await hashClientSecret(clientSecret);

  const res = await client.query<OAuthClientRow>(
    `INSERT INTO chronograph.oauth_clients (client_id, tenant_id, name, secret_hash, roles)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING ${OAUTH_CLIENT_COLUMNS}`,
    [clientId, opts.tenantId, opts.name, secretHash, validRoles],
  );
  return {
    clientSecret,
    record: toOAuthClientRecord(res.rows[0]!),
  };
}

export async function listOAuthClients(
  client: pg.PoolClient,
  tenantId: string,
): Promise<OAuthClientRecord[]> {
  const res = await client.query<OAuthClientRow>(
    `SELECT ${OAUTH_CLIENT_COLUMNS}
     FROM chronograph.oauth_clients
     WHERE tenant_id = $1
     ORDER BY created_at DESC`,
    [tenantId],
  );
  return res.rows.map(toOAuthClientRecord);
}

export async function revokeOAuthClient(
  client: pg.PoolClient,
  tenantId: string,
  clientId: string,
): Promise<OAuthClientRecord | null> {
  const res = await client.query<OAuthClientRow>(
    `UPDATE chronograph.oauth_clients
     SET revoked_at = COALESCE(revoked_at, now())
     WHERE tenant_id = $1 AND client_id = $2
     RETURNING ${OAUTH_CLIENT_COLUMNS}`,
    [tenantId, clientId],
  );
  return res.rows[0] ? toOAuthClientRecord(res.rows[0]) : null;
}

export interface WorkerClientRecord {
  clientId: string;
  tenantId: string;
  namespace: string;
  allowedQueues: string[];
  allowedQueueMode: QueueMode;
  revokedAt: string | null;
  createdAt: string;
}

interface WorkerClientRow {
  client_id: string;
  tenant_id: string;
  namespace: string;
  allowed_queues: string[];
  allowed_queue_mode: QueueMode;
  revoked_at: Date | null;
  created_at: Date;
}

const WORKER_CLIENT_COLUMNS =
  "client_id, tenant_id, namespace, allowed_queues, allowed_queue_mode, revoked_at, created_at";

function toWorkerClientRecord(row: WorkerClientRow): WorkerClientRecord {
  return {
    clientId: row.client_id,
    tenantId: row.tenant_id,
    namespace: row.namespace,
    allowedQueues: row.allowed_queues,
    allowedQueueMode: row.allowed_queue_mode,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

export async function createWorkerClient(
  client: pg.PoolClient,
  opts: {
    tenantId: string;
    namespace?: string;
    allowedQueues: readonly string[];
    allowedQueueMode: QueueMode;
  },
): Promise<{ record: WorkerClientRecord; clientSecret: string }> {
  const { namespace, queues } = normalizeWorkerClientConfig(opts);
  const clientId = generateWorkerClientId();
  const clientSecret = generateSecretToken();
  const secretHash = await hashClientSecret(clientSecret);

  const res = await client.query<WorkerClientRow>(
    `INSERT INTO chronograph.worker_clients (
       client_id, tenant_id, namespace, secret_hash, allowed_queues, allowed_queue_mode
     ) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${WORKER_CLIENT_COLUMNS}`,
    [clientId, opts.tenantId, namespace, secretHash, queues, opts.allowedQueueMode],
  );
  return {
    clientSecret,
    record: toWorkerClientRecord(res.rows[0]!),
  };
}

/**
 * Idempotent seed/bootstrap upsert for a deterministic worker client ID within the same tenant
 * (e.g., `seed-demo.ts`). Guards `WHERE worker_clients.tenant_id = EXCLUDED.tenant_id` so it can
 * never overwrite another tenant's client.
 */
export async function seedWorkerClient(
  pool: pg.Pool,
  opts: {
    clientId: string;
    tenantId: string;
    namespace?: string;
    allowedQueues: readonly string[];
    allowedQueueMode: QueueMode;
    clientSecret: string;
  },
): Promise<WorkerClientRecord> {
  const { namespace, queues } = normalizeWorkerClientConfig(opts);
  const secretHash = await hashClientSecret(opts.clientSecret);

  return withRoleTx(pool, "chronograph_system", async (client) => {
    const res = await client.query<WorkerClientRow>(
      `INSERT INTO chronograph.worker_clients (
         client_id, tenant_id, namespace, secret_hash, allowed_queues, allowed_queue_mode, revoked_at
       ) VALUES ($1, $2, $3, $4, $5, $6, NULL)
       ON CONFLICT (client_id) DO UPDATE
         SET namespace = EXCLUDED.namespace,
             secret_hash = EXCLUDED.secret_hash,
             allowed_queues = EXCLUDED.allowed_queues,
             allowed_queue_mode = EXCLUDED.allowed_queue_mode,
             revoked_at = NULL
         WHERE chronograph.worker_clients.tenant_id = EXCLUDED.tenant_id
       RETURNING ${WORKER_CLIENT_COLUMNS}`,
      [opts.clientId, opts.tenantId, namespace, secretHash, queues, opts.allowedQueueMode],
    );
    const row = res.rows[0];
    if (!row) {
      throw new AdminValidationError(
        `Worker client ID "${opts.clientId}" already belongs to another tenant`,
      );
    }
    return toWorkerClientRecord(row);
  });
}

export async function listWorkerClients(
  client: pg.PoolClient,
  tenantId: string,
): Promise<WorkerClientRecord[]> {
  const res = await client.query<WorkerClientRow>(
    `SELECT ${WORKER_CLIENT_COLUMNS}
     FROM chronograph.worker_clients
     WHERE tenant_id = $1
     ORDER BY created_at DESC`,
    [tenantId],
  );
  return res.rows.map(toWorkerClientRecord);
}

export async function revokeWorkerClient(
  client: pg.PoolClient,
  tenantId: string,
  clientId: string,
): Promise<WorkerClientRecord | null> {
  const res = await client.query<WorkerClientRow>(
    `UPDATE chronograph.worker_clients
     SET revoked_at = COALESCE(revoked_at, now())
     WHERE tenant_id = $1 AND client_id = $2
     RETURNING ${WORKER_CLIENT_COLUMNS}`,
    [tenantId, clientId],
  );
  return res.rows[0] ? toWorkerClientRecord(res.rows[0]) : null;
}
