import type pg from "pg";
import type { QueueMode } from "@hrbn/chronograph-protocol";

export interface OidcUserLookup {
  userId: string;
  tenantId: string;
  email: string;
}

export async function lookupOidcUser(
  pool: pg.Pool,
  oidcSub: string,
): Promise<OidcUserLookup | null> {
  const res = await pool.query<{ user_id: string; tenant_id: string; email: string }>(
    "SELECT user_id, tenant_id, email FROM chronograph.lookup_oidc_user_v1($1)",
    [oidcSub],
  );
  const row = res.rows[0];
  if (!row) return null;
  return { userId: row.user_id, tenantId: row.tenant_id, email: row.email };
}

export interface WorkerClientLookup {
  clientId: string;
  tenantId: string;
  namespace: string;
  secretHash: string;
  allowedQueues: string[];
  allowedQueueMode: QueueMode;
}

export async function lookupWorkerClient(
  pool: pg.Pool,
  clientId: string,
): Promise<WorkerClientLookup | null> {
  const res = await pool.query<{
    client_id: string;
    tenant_id: string;
    namespace: string;
    secret_hash: string;
    allowed_queues: string[];
    allowed_queue_mode: QueueMode;
  }>("SELECT * FROM chronograph.lookup_worker_client_v1($1)", [clientId]);
  const row = res.rows[0];
  if (!row) return null;
  return {
    clientId: row.client_id,
    tenantId: row.tenant_id,
    namespace: row.namespace,
    secretHash: row.secret_hash,
    allowedQueues: row.allowed_queues,
    allowedQueueMode: row.allowed_queue_mode,
  };
}

export async function lookupTenantWebhook(
  pool: pg.Pool,
  tenantSlug: string,
): Promise<{ tenantId: string; webhookSecret: string | null } | null> {
  const res = await pool.query<{ tenant_id: string; webhook_secret: string | null }>(
    "SELECT tenant_id, webhook_secret FROM chronograph.lookup_tenant_webhook_v1($1)",
    [tenantSlug],
  );
  const row = res.rows[0];
  if (!row) return null;
  return { tenantId: row.tenant_id, webhookSecret: row.webhook_secret };
}

export interface ApiKeyLookup {
  id: string;
  keyPrefix: string;
  tenantId: string;
  name: string;
  secretHash: string;
  roles: string[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export async function lookupApiKey(
  pool: pg.Pool,
  keyPrefix: string,
): Promise<ApiKeyLookup | null> {
  const res = await pool.query<{
    id: string;
    key_prefix: string;
    tenant_id: string;
    name: string;
    secret_hash: string;
    roles: string[];
    expires_at: Date | null;
    revoked_at: Date | null;
    last_used_at: Date | null;
  }>("SELECT * FROM chronograph.lookup_api_key_v1($1)", [keyPrefix]);
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    keyPrefix: row.key_prefix,
    tenantId: row.tenant_id,
    name: row.name,
    secretHash: row.secret_hash,
    roles: row.roles,
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
    lastUsedAt: row.last_used_at ? row.last_used_at.toISOString() : null,
  };
}

/**
 * Throttled last_used_at touch inside a tenant-scoped transaction (SQL WHERE guards
 * against concurrent races; callers should also skip calling when lookup lastUsedAt < 60s).
 */
export async function touchApiKeyLastUsed(
  client: pg.PoolClient,
  keyId: string,
): Promise<boolean> {
  const res = await client.query(
    `UPDATE chronograph.api_keys
     SET last_used_at = now()
     WHERE id = $1
       AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')`,
    [keyId],
  );
  return (res.rowCount ?? 0) > 0;
}

export interface OAuthClientLookup {
  clientId: string;
  tenantId: string;
  name: string;
  secretHash: string;
  roles: string[];
  revokedAt: string | null;
}

export async function lookupOAuthClient(
  pool: pg.Pool,
  clientId: string,
): Promise<OAuthClientLookup | null> {
  const res = await pool.query<{
    client_id: string;
    tenant_id: string;
    name: string;
    secret_hash: string;
    roles: string[];
    revoked_at: Date | null;
  }>("SELECT * FROM chronograph.lookup_oauth_client_v1($1)", [clientId]);
  const row = res.rows[0];
  if (!row) return null;
  return {
    clientId: row.client_id,
    tenantId: row.tenant_id,
    name: row.name,
    secretHash: row.secret_hash,
    roles: row.roles,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
  };
}

export async function getUserRoles(
  client: pg.PoolClient,
  userId: string,
): Promise<string[]> {
  const res = await client.query<{ role: string }>(
    "SELECT role FROM chronograph.tenant_memberships WHERE user_id = $1",
    [userId],
  );
  return res.rows.map((r) => r.role);
}

export interface WebAuthnCredentialRecord {
  id: string;
  credentialId: string;
  publicKey: Uint8Array;
  signCount: number;
  backupEligible: boolean;
  backupState: boolean;
  transports: string[];
}

export async function listUserWebAuthnCredentials(
  client: pg.PoolClient,
  userId: string,
): Promise<WebAuthnCredentialRecord[]> {
  const res = await client.query<{
    id: string;
    credential_id: string;
    public_key: Buffer;
    sign_count: string;
    backup_eligible: boolean;
    backup_state: boolean;
    transports: string[];
  }>(
    `SELECT id, credential_id, public_key, sign_count, backup_eligible, backup_state, transports
     FROM chronograph.webauthn_credentials
     WHERE user_id = $1`,
    [userId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    credentialId: r.credential_id,
    publicKey: new Uint8Array(r.public_key),
    signCount: Number(r.sign_count),
    backupEligible: r.backup_eligible,
    backupState: r.backup_state,
    transports: Array.isArray(r.transports) ? r.transports : [],
  }));
}

export async function insertWebAuthnCredential(
  client: pg.PoolClient,
  opts: {
    tenantId: string;
    userId: string;
    credentialId: string;
    publicKey: Uint8Array;
    signCount: number;
    backupEligible: boolean;
    backupState: boolean;
    transports: string[];
  },
): Promise<{ id: string }> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO chronograph.webauthn_credentials (
       tenant_id, user_id, credential_id, public_key, sign_count,
       backup_eligible, backup_state, transports
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     RETURNING id`,
    [
      opts.tenantId,
      opts.userId,
      opts.credentialId,
      Buffer.from(opts.publicKey),
      String(opts.signCount),
      opts.backupEligible,
      opts.backupState,
      JSON.stringify(opts.transports),
    ],
  );
  return { id: res.rows[0]!.id };
}
