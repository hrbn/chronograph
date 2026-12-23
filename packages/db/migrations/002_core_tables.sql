-- 002_core_tables.sql
-- Core PostgreSQL 17 tables, constraints, triggers, and operational indexes.

CREATE TABLE chronograph.tenants (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug           TEXT NOT NULL UNIQUE,
  webhook_secret TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE chronograph.users (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES chronograph.tenants(id),
  oidc_sub   TEXT NOT NULL,
  email      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, oidc_sub)
);

CREATE TABLE chronograph.tenant_memberships (
  user_id   UUID NOT NULL REFERENCES chronograph.users(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES chronograph.tenants(id) ON DELETE CASCADE,
  role      TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'finance_approver', 'tenant_admin')),
  PRIMARY KEY (user_id, tenant_id, role)
);

CREATE TABLE chronograph.worker_clients (
  client_id          TEXT PRIMARY KEY,
  tenant_id          UUID NOT NULL REFERENCES chronograph.tenants(id) ON DELETE CASCADE,
  namespace          TEXT NOT NULL DEFAULT 'default',
  secret_hash        TEXT NOT NULL,
  allowed_queues     TEXT[] NOT NULL,
  allowed_queue_mode TEXT NOT NULL CHECK (allowed_queue_mode IN ('live', 'shadow')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE chronograph.webauthn_credentials (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES chronograph.tenants(id) ON DELETE CASCADE,
  user_id         UUID NOT NULL REFERENCES chronograph.users(id) ON DELETE CASCADE,
  credential_id   TEXT NOT NULL UNIQUE,
  public_key      BYTEA NOT NULL,
  sign_count      BIGINT NOT NULL DEFAULT 0,
  backup_eligible BOOLEAN NOT NULL DEFAULT false,
  backup_state    BOOLEAN NOT NULL DEFAULT false,
  transports      JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_webauthn_creds_user
  ON chronograph.webauthn_credentials (tenant_id, user_id);

CREATE TABLE chronograph.workflow_runs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id           TEXT NOT NULL,
  tenant_id             UUID NOT NULL REFERENCES chronograph.tenants(id),
  namespace             TEXT NOT NULL DEFAULT 'default',
  workflow_name         TEXT NOT NULL,
  queue_name            TEXT NOT NULL DEFAULT 'default',
  idempotency_key       TEXT,
  status                TEXT NOT NULL CHECK (status IN (
                          'RUNNING', 'SUSPENDED', 'COMPLETED', 'FAILED',
                          'CANCELED', 'CONTINUED_AS_NEW', 'QUARANTINED_NONDETERMINISM'
                        )),
  parent_run_id         UUID REFERENCES chronograph.workflow_runs(id),
  forked_from_seq       INT,
  is_shadow             BOOLEAN NOT NULL DEFAULT false,
  mock_overrides_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  continued_from_run_id UUID REFERENCES chronograph.workflow_runs(id),
  continued_to_run_id   UUID REFERENCES chronograph.workflow_runs(id),
  last_seq              INT NOT NULL DEFAULT 0,
  has_pending_events    BOOLEAN NOT NULL DEFAULT false,
  quarantine_diff_json  JSONB,
  input_json            JSONB NOT NULL,
  output_json           JSONB,
  error_json            JSONB,
  trace_context         JSONB,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at          TIMESTAMPTZ
);

CREATE UNIQUE INDEX uq_runs_idempotency
  ON chronograph.workflow_runs (tenant_id, namespace, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX uq_runs_active_workflow_id
  ON chronograph.workflow_runs (tenant_id, namespace, workflow_id)
  WHERE status IN ('RUNNING', 'SUSPENDED', 'QUARANTINED_NONDETERMINISM') AND is_shadow = false;

CREATE INDEX idx_runs_tenant_list
  ON chronograph.workflow_runs (tenant_id, namespace, status, workflow_name, updated_at DESC);

CREATE TABLE chronograph.workflow_events (
  run_id          UUID NOT NULL REFERENCES chronograph.workflow_runs(id),
  seq             INT NOT NULL,
  tenant_id       UUID NOT NULL,
  event_type      TEXT NOT NULL,
  command_id      TEXT,
  scheduled_seq   INT,
  worker_build_id TEXT,
  payload_json    JSONB NOT NULL,
  trace_context   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq),
  -- 256 KiB raw UTF-8 application cap + JSONB binary storage overhead
  CONSTRAINT chk_payload_size CHECK (pg_column_size(payload_json) <= 300000)
);

CREATE OR REPLACE FUNCTION chronograph.forbid_event_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'chronograph.workflow_events is strictly append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_workflow_events_immutable
BEFORE UPDATE OR DELETE ON chronograph.workflow_events
FOR EACH ROW EXECUTE FUNCTION chronograph.forbid_event_mutation();

CREATE TABLE chronograph.run_fork_segments (
  run_id        UUID NOT NULL REFERENCES chronograph.workflow_runs(id),
  ordinal       INT NOT NULL,
  tenant_id     UUID NOT NULL,
  source_run_id UUID NOT NULL REFERENCES chronograph.workflow_runs(id),
  from_seq      INT NOT NULL,
  to_seq        INT NOT NULL,
  PRIMARY KEY (run_id, ordinal),
  CONSTRAINT chk_segment_bounds CHECK (from_seq >= 1 AND to_seq >= from_seq)
);

CREATE INDEX idx_fork_segments_source
  ON chronograph.run_fork_segments (source_run_id);

CREATE TABLE chronograph.pending_signals (
  id              BIGSERIAL PRIMARY KEY,
  tenant_id       UUID NOT NULL,
  namespace       TEXT NOT NULL DEFAULT 'default',
  workflow_id     TEXT NOT NULL,
  signal_name     TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_json    JSONB NOT NULL,
  trace_context   JSONB,
  consumed_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, namespace, workflow_id, idempotency_key)
);

CREATE INDEX idx_pending_signals_unconsumed
  ON chronograph.pending_signals (tenant_id, namespace, workflow_id, id)
  WHERE consumed_at IS NULL;

CREATE TABLE chronograph.task_queue (
  id               BIGSERIAL PRIMARY KEY,
  tenant_id        UUID NOT NULL,
  namespace        TEXT NOT NULL DEFAULT 'default',
  queue_name       TEXT NOT NULL,
  queue_mode       TEXT NOT NULL DEFAULT 'live' CHECK (queue_mode IN ('live', 'shadow')),
  task_type        TEXT NOT NULL CHECK (task_type IN ('WORKFLOW_TURN', 'ACTIVITY')),
  run_id           UUID NOT NULL REFERENCES chronograph.workflow_runs(id),
  scheduled_seq    INT,
  command_id       TEXT,
  activity_name    TEXT,
  payload_json     JSONB NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('PENDING', 'LEASED')),
  cancel_requested BOOLEAN NOT NULL DEFAULT false,
  available_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  leased_until     TIMESTAMPTZ,
  lease_owner      TEXT,
  fence_token      BIGINT NOT NULL DEFAULT 0,
  attempt          INT NOT NULL DEFAULT 0,
  max_attempts     INT NOT NULL DEFAULT 3,
  last_error       JSONB,
  trace_context    JSONB,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE chronograph.task_queue SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

-- Tenant-leading polling index (prevents cross-tenant index scans under RLS;
-- WORKFLOW_TURN and ACTIVITY are claimed via separate queries)
CREATE INDEX idx_task_queue_poll
  ON chronograph.task_queue (tenant_id, namespace, queue_name, queue_mode, task_type, available_at, id)
  WHERE status = 'PENDING';

CREATE UNIQUE INDEX uq_active_workflow_turn
  ON chronograph.task_queue (run_id)
  WHERE task_type = 'WORKFLOW_TURN' AND status IN ('PENDING', 'LEASED');

CREATE INDEX idx_task_queue_reaper
  ON chronograph.task_queue (leased_until)
  WHERE status = 'LEASED';

CREATE TABLE chronograph.dead_letter_tasks (
  id               BIGSERIAL PRIMARY KEY,
  original_task_id BIGINT NOT NULL,
  tenant_id        UUID NOT NULL,
  namespace        TEXT NOT NULL,
  queue_name       TEXT NOT NULL,
  queue_mode       TEXT NOT NULL,
  task_type        TEXT NOT NULL,
  run_id           UUID NOT NULL REFERENCES chronograph.workflow_runs(id),
  scheduled_seq    INT,
  command_id       TEXT,
  activity_name    TEXT,
  payload_json     JSONB NOT NULL,
  attempt          INT NOT NULL,
  max_attempts     INT NOT NULL,
  last_error       JSONB,
  failure_reason   TEXT NOT NULL,
  trace_context    JSONB,
  failed_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_dlq_tenant
  ON chronograph.dead_letter_tasks (tenant_id, failed_at DESC);

CREATE TABLE chronograph.timers (
  id            BIGSERIAL PRIMARY KEY,
  tenant_id     UUID NOT NULL,
  run_id        UUID NOT NULL REFERENCES chronograph.workflow_runs(id),
  scheduled_seq INT NOT NULL,
  command_id    TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('SLEEP', 'APPROVAL_TIMEOUT', 'SIGNAL_TIMEOUT')),
  fire_at       TIMESTAMPTZ NOT NULL,
  fired_at      TIMESTAMPTZ,
  canceled_at   TIMESTAMPTZ,
  trace_context JSONB,
  UNIQUE (run_id, scheduled_seq)
);

CREATE INDEX idx_timers_due
  ON chronograph.timers (fire_at)
  WHERE fired_at IS NULL AND canceled_at IS NULL;

CREATE TABLE chronograph.approval_requests (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  run_id           UUID NOT NULL REFERENCES chronograph.workflow_runs(id),
  scheduled_seq    INT NOT NULL,
  command_id       TEXT NOT NULL,
  is_shadow        BOOLEAN NOT NULL DEFAULT false,
  required_role    TEXT NOT NULL,
  require_passkey  BOOLEAN NOT NULL DEFAULT false,
  payload_json     JSONB NOT NULL,
  payload_digest   BYTEA NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED')),
  decided_by       UUID REFERENCES chronograph.users(id),
  decided_at       TIMESTAMPTZ,
  decision_reason  TEXT,
  webauthn_receipt JSONB,
  expires_at       TIMESTAMPTZ,
  trace_context    JSONB,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, scheduled_seq)
);

CREATE INDEX idx_approvals_inbox
  ON chronograph.approval_requests (tenant_id, is_shadow, status, required_role, created_at DESC);

CREATE TABLE chronograph.webauthn_challenges (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES chronograph.tenants(id) ON DELETE CASCADE,
  user_id            UUID NOT NULL REFERENCES chronograph.users(id) ON DELETE CASCADE,
  approval_id        UUID REFERENCES chronograph.approval_requests(id) ON DELETE CASCADE,
  decision           TEXT CHECK (decision IS NULL OR decision IN ('APPROVED', 'REJECTED')),
  nonce              TEXT NOT NULL,
  expected_challenge TEXT NOT NULL,
  expires_at         TIMESTAMPTZ NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_webauthn_challenges_exp
  ON chronograph.webauthn_challenges (expires_at);
