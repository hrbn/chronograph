-- 008_service_auth.sql
-- Adds tenant-scoped API keys and OAuth2 client_credentials clients, soft revocation on
-- worker_clients, global oidc_sub uniqueness on users, column-restricted grants for
-- chronograph_api (excluding secret_hash), and managed-RDS PG17 compatible RLS policies
-- (scoping tenant_isolation_* to chronograph_api and system_access_* to chronograph_system
-- across all 15 FORCE RLS tables).

CREATE TABLE IF NOT EXISTS chronograph.api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_prefix   TEXT NOT NULL UNIQUE,
  tenant_id    UUID NOT NULL REFERENCES chronograph.tenants(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  secret_hash  TEXT NOT NULL,
  roles        TEXT[] NOT NULL CHECK (
                 cardinality(roles) > 0
                 AND roles <@ ARRAY['viewer', 'operator', 'finance_approver', 'tenant_admin']::TEXT[]
               ),
  expires_at   TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_api_keys_tenant
  ON chronograph.api_keys (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chronograph.oauth_clients (
  client_id   TEXT PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES chronograph.tenants(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  roles       TEXT[] NOT NULL CHECK (
                cardinality(roles) > 0
                AND roles <@ ARRAY['viewer', 'operator', 'finance_approver', 'tenant_admin']::TEXT[]
              ),
  revoked_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_oauth_clients_tenant
  ON chronograph.oauth_clients (tenant_id, created_at DESC);

ALTER TABLE chronograph.worker_clients
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

-- Retain UNIQUE (tenant_id, oidc_sub) for idempotent same-tenant upserts while adding
-- global UNIQUE (oidc_sub) so lookup_oidc_user_v1 cannot be hijacked across tenants.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_users_oidc_sub'
      AND conrelid = 'chronograph.users'::regclass
  ) THEN
    ALTER TABLE chronograph.users
      ADD CONSTRAINT uq_users_oidc_sub UNIQUE (oidc_sub);
  END IF;
END
$$;

GRANT ALL PRIVILEGES ON chronograph.api_keys, chronograph.oauth_clients TO chronograph_system;

-- Column-restricted grants for chronograph_api under FORCE RLS (explicitly excluding secret_hash)
REVOKE ALL ON chronograph.api_keys FROM chronograph_api;
REVOKE ALL ON chronograph.oauth_clients FROM chronograph_api;
REVOKE ALL ON chronograph.worker_clients FROM chronograph_api;

GRANT SELECT (id, key_prefix, tenant_id, name, roles, expires_at, revoked_at, last_used_at, created_at),
      INSERT,
      UPDATE (revoked_at, last_used_at)
  ON chronograph.api_keys TO chronograph_api;

GRANT SELECT (client_id, tenant_id, name, roles, revoked_at, created_at),
      INSERT,
      UPDATE (revoked_at)
  ON chronograph.oauth_clients TO chronograph_api;

GRANT SELECT (client_id, tenant_id, namespace, allowed_queues, allowed_queue_mode, revoked_at, created_at),
      INSERT,
      UPDATE (revoked_at)
  ON chronograph.worker_clients TO chronograph_api;

-- Re-scope tenant_isolation_* policies strictly TO chronograph_api (preventing non-UUID
-- app.tenant_id cast errors under NOBYPASSRLS) and add system_access_* TO chronograph_system
-- across all 15 FORCE RLS tables.
DO $$
DECLARE
  tbl TEXT;
  rls_tables TEXT[] := ARRAY[
    'users',
    'tenant_memberships',
    'webauthn_credentials',
    'webauthn_challenges',
    'workflow_runs',
    'workflow_events',
    'run_fork_segments',
    'pending_signals',
    'task_queue',
    'dead_letter_tasks',
    'timers',
    'approval_requests',
    'worker_clients',
    'api_keys',
    'oauth_clients'
  ];
BEGIN
  FOREACH tbl IN ARRAY rls_tables LOOP
    EXECUTE format('ALTER TABLE chronograph.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE chronograph.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON chronograph.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON chronograph.%I FOR ALL TO chronograph_api ' ||
      'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) ' ||
      'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      tbl, tbl
    );
    EXECUTE format('DROP POLICY IF EXISTS system_access_%I ON chronograph.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY system_access_%I ON chronograph.%I FOR ALL TO chronograph_system ' ||
      'USING (true) WITH CHECK (true)',
      tbl, tbl
    );
  END LOOP;
END
$$;

-- Update worker client pre-auth lookup to exclude soft-revoked clients
CREATE OR REPLACE FUNCTION chronograph.lookup_worker_client_v1(p_client_id TEXT)
RETURNS TABLE (
  client_id          TEXT,
  tenant_id          UUID,
  namespace          TEXT,
  secret_hash        TEXT,
  allowed_queues     TEXT[],
  allowed_queue_mode TEXT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, chronograph
AS $$
  SELECT wc.client_id, wc.tenant_id, wc.namespace, wc.secret_hash, wc.allowed_queues, wc.allowed_queue_mode
  FROM chronograph.worker_clients wc
  WHERE wc.client_id = p_client_id
    AND wc.revoked_at IS NULL
  LIMIT 1;
$$;

ALTER FUNCTION chronograph.lookup_worker_client_v1(TEXT) OWNER TO chronograph_system;
REVOKE ALL ON FUNCTION chronograph.lookup_worker_client_v1(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chronograph.lookup_worker_client_v1(TEXT)
  TO chronograph_api, chronograph_system;

-- Pre-auth lookup helper for static tenant-scoped API keys (returns last_used_at so callers
-- skip opening a write transaction when fresh)
CREATE OR REPLACE FUNCTION chronograph.lookup_api_key_v1(p_key_prefix TEXT)
RETURNS TABLE (
  id           UUID,
  key_prefix   TEXT,
  tenant_id    UUID,
  name         TEXT,
  secret_hash  TEXT,
  roles        TEXT[],
  expires_at   TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, chronograph
AS $$
  SELECT k.id, k.key_prefix, k.tenant_id, k.name, k.secret_hash, k.roles,
         k.expires_at, k.revoked_at, k.last_used_at
  FROM chronograph.api_keys k
  WHERE k.key_prefix = p_key_prefix
  LIMIT 1;
$$;

ALTER FUNCTION chronograph.lookup_api_key_v1(TEXT) OWNER TO chronograph_system;
REVOKE ALL ON FUNCTION chronograph.lookup_api_key_v1(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chronograph.lookup_api_key_v1(TEXT)
  TO chronograph_api, chronograph_system;

-- Pre-auth lookup helper for OAuth2 client_credentials clients
CREATE OR REPLACE FUNCTION chronograph.lookup_oauth_client_v1(p_client_id TEXT)
RETURNS TABLE (
  client_id   TEXT,
  tenant_id   UUID,
  name        TEXT,
  secret_hash TEXT,
  roles       TEXT[],
  revoked_at  TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, chronograph
AS $$
  SELECT oc.client_id, oc.tenant_id, oc.name, oc.secret_hash, oc.roles, oc.revoked_at
  FROM chronograph.oauth_clients oc
  WHERE oc.client_id = p_client_id
  LIMIT 1;
$$;

ALTER FUNCTION chronograph.lookup_oauth_client_v1(TEXT) OWNER TO chronograph_system;
REVOKE ALL ON FUNCTION chronograph.lookup_oauth_client_v1(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chronograph.lookup_oauth_client_v1(TEXT)
  TO chronograph_api, chronograph_system;
