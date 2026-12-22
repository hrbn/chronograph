-- 004_security_definer_functions.sql
-- Transactional app ingress and pre-auth lookup functions owned by chronograph_system (BYPASSRLS).

CREATE OR REPLACE FUNCTION chronograph.start_run_v1(
  p_tenant_id       UUID,
  p_namespace       TEXT,
  p_workflow_name   TEXT,
  p_workflow_id     TEXT,
  p_queue_name      TEXT,
  p_idempotency_key TEXT,
  p_input_json      JSONB,
  p_trace_context   JSONB DEFAULT NULL
)
RETURNS TABLE (run_id UUID, outcome TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chronograph
AS $$
DECLARE
  v_allowed_tenant TEXT;
  v_run_id         UUID;
  v_existing_id    UUID;
  v_queue          TEXT := COALESCE(NULLIF(p_queue_name, ''), 'default');
  v_namespace      TEXT := COALESCE(NULLIF(p_namespace, ''), 'default');
BEGIN
  -- Optional per-tenant DB role guard (set via ALTER ROLE ... SET app.allowed_tenant_id = '...')
  v_allowed_tenant := NULLIF(current_setting('app.allowed_tenant_id', true), '');
  IF v_allowed_tenant IS NOT NULL AND v_allowed_tenant::uuid <> p_tenant_id THEN
    RAISE EXCEPTION 'Tenant % is not permitted for current database role', p_tenant_id
      USING ERRCODE = '42501';
  END IF;

  IF octet_length(p_input_json::text) > 262144 THEN
    RAISE EXCEPTION 'Workflow input payload exceeds 262144 UTF-8 bytes'
      USING ERRCODE = '22000';
  END IF;

  BEGIN
    INSERT INTO chronograph.workflow_runs (
      workflow_id, tenant_id, namespace, workflow_name, queue_name,
      idempotency_key, status, last_seq, input_json, trace_context
    )
    VALUES (
      p_workflow_id, p_tenant_id, v_namespace, p_workflow_name, v_queue,
      p_idempotency_key, 'RUNNING', 1, p_input_json, p_trace_context
    )
    RETURNING id INTO v_run_id;

    -- Base self-segment for disjoint CoW fork history reads
    INSERT INTO chronograph.run_fork_segments (
      run_id, ordinal, tenant_id, source_run_id, from_seq, to_seq
    )
    VALUES (v_run_id, 0, p_tenant_id, v_run_id, 1, 2147483647);

    INSERT INTO chronograph.workflow_events (
      run_id, seq, tenant_id, event_type, payload_json, trace_context
    )
    VALUES (
      v_run_id,
      1,
      p_tenant_id,
      'WORKFLOW_STARTED',
      jsonb_build_object(
        'workflowName', p_workflow_name,
        'workflowId', p_workflow_id,
        'queueName', v_queue,
        'input', p_input_json
      ),
      p_trace_context
    );

    INSERT INTO chronograph.task_queue (
      tenant_id, namespace, queue_name, queue_mode, task_type,
      run_id, payload_json, status, trace_context
    )
    VALUES (
      p_tenant_id, v_namespace, v_queue, 'live', 'WORKFLOW_TURN',
      v_run_id, '{}'::jsonb, 'PENDING', p_trace_context
    );

    RETURN QUERY SELECT v_run_id, 'CREATED'::TEXT;
    RETURN;
  EXCEPTION
    WHEN unique_violation THEN
      IF p_idempotency_key IS NOT NULL THEN
        SELECT r.id INTO v_existing_id
        FROM chronograph.workflow_runs r
        WHERE r.tenant_id = p_tenant_id
          AND r.namespace = v_namespace
          AND r.idempotency_key = p_idempotency_key
        LIMIT 1;

        IF v_existing_id IS NOT NULL THEN
          RETURN QUERY SELECT v_existing_id, 'IDEMPOTENT_REPLAY'::TEXT;
          RETURN;
        END IF;
      END IF;

      SELECT r.id INTO v_existing_id
      FROM chronograph.workflow_runs r
      WHERE r.tenant_id = p_tenant_id
        AND r.namespace = v_namespace
        AND r.workflow_id = p_workflow_id
        AND r.status IN ('RUNNING', 'SUSPENDED', 'QUARANTINED_NONDETERMINISM')
        AND r.is_shadow = false
      LIMIT 1;

      RETURN QUERY SELECT v_existing_id, 'ACTIVE_CONFLICT'::TEXT;
      RETURN;
  END;
END;
$$;

ALTER FUNCTION chronograph.start_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB)
  OWNER TO chronograph_system;

CREATE OR REPLACE FUNCTION chronograph.signal_run_v1(
  p_tenant_id       UUID,
  p_namespace       TEXT,
  p_workflow_id     TEXT,
  p_signal_name     TEXT,
  p_idempotency_key TEXT,
  p_payload_json    JSONB,
  p_trace_context   JSONB DEFAULT NULL
)
RETURNS TABLE (signal_id BIGINT, duplicated BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chronograph
AS $$
DECLARE
  v_allowed_tenant TEXT;
  v_signal_id      BIGINT;
  v_namespace      TEXT := COALESCE(NULLIF(p_namespace, ''), 'default');
  v_run_id         UUID;
  v_queue_name     TEXT;
BEGIN
  v_allowed_tenant := NULLIF(current_setting('app.allowed_tenant_id', true), '');
  IF v_allowed_tenant IS NOT NULL AND v_allowed_tenant::uuid <> p_tenant_id THEN
    RAISE EXCEPTION 'Tenant % is not permitted for current database role', p_tenant_id
      USING ERRCODE = '42501';
  END IF;

  IF octet_length(p_payload_json::text) > 262144 THEN
    RAISE EXCEPTION 'Signal payload exceeds 262144 UTF-8 bytes'
      USING ERRCODE = '22000';
  END IF;

  INSERT INTO chronograph.pending_signals (
    tenant_id, namespace, workflow_id, signal_name,
    idempotency_key, payload_json, trace_context
  )
  VALUES (
    p_tenant_id, v_namespace, p_workflow_id, p_signal_name,
    p_idempotency_key, p_payload_json, p_trace_context
  )
  ON CONFLICT (tenant_id, namespace, workflow_id, idempotency_key) DO NOTHING
  RETURNING id INTO v_signal_id;

  IF v_signal_id IS NULL THEN
    SELECT s.id INTO v_signal_id
    FROM chronograph.pending_signals s
    WHERE s.tenant_id = p_tenant_id
      AND s.namespace = v_namespace
      AND s.workflow_id = p_workflow_id
      AND s.idempotency_key = p_idempotency_key
    LIMIT 1;
    RETURN QUERY SELECT v_signal_id, true;
    RETURN;
  END IF;

  -- Unlocked MVCC lookup + non-blocking turn coalesce (never locks workflow_runs in caller tx)
  SELECT r.id, r.queue_name INTO v_run_id, v_queue_name
  FROM chronograph.workflow_runs r
  WHERE r.tenant_id = p_tenant_id
    AND r.namespace = v_namespace
    AND r.workflow_id = p_workflow_id
    AND r.status IN ('RUNNING', 'SUSPENDED')
    AND r.is_shadow = false
  LIMIT 1;

  IF v_run_id IS NOT NULL THEN
    INSERT INTO chronograph.task_queue (
      tenant_id, namespace, queue_name, queue_mode, task_type,
      run_id, payload_json, status, trace_context
    )
    VALUES (
      p_tenant_id, v_namespace, v_queue_name, 'live', 'WORKFLOW_TURN',
      v_run_id, '{}'::jsonb, 'PENDING', p_trace_context
    )
    ON CONFLICT DO NOTHING;
  END IF;

  RETURN QUERY SELECT v_signal_id, false;
END;
$$;

ALTER FUNCTION chronograph.signal_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB)
  OWNER TO chronograph_system;

-- Pre-auth lookup helpers for chronograph_api prior to establishing app.tenant_id
CREATE OR REPLACE FUNCTION chronograph.lookup_oidc_user_v1(p_oidc_sub TEXT)
RETURNS TABLE (user_id UUID, tenant_id UUID, email TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, chronograph
AS $$
  SELECT u.id, u.tenant_id, u.email
  FROM chronograph.users u
  WHERE u.oidc_sub = p_oidc_sub
  LIMIT 1;
$$;

ALTER FUNCTION chronograph.lookup_oidc_user_v1(TEXT) OWNER TO chronograph_system;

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
  LIMIT 1;
$$;

ALTER FUNCTION chronograph.lookup_worker_client_v1(TEXT) OWNER TO chronograph_system;

CREATE OR REPLACE FUNCTION chronograph.lookup_tenant_webhook_v1(p_tenant_slug TEXT)
RETURNS TABLE (tenant_id UUID, webhook_secret TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, chronograph
AS $$
  SELECT t.id, t.webhook_secret
  FROM chronograph.tenants t
  WHERE t.slug = p_tenant_slug
  LIMIT 1;
$$;

ALTER FUNCTION chronograph.lookup_tenant_webhook_v1(TEXT) OWNER TO chronograph_system;

REVOKE ALL ON FUNCTION chronograph.start_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION chronograph.signal_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION chronograph.lookup_oidc_user_v1(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION chronograph.lookup_worker_client_v1(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION chronograph.lookup_tenant_webhook_v1(TEXT) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION chronograph.start_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB)
  TO chronograph_api, chronograph_system;
GRANT EXECUTE ON FUNCTION chronograph.signal_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB)
  TO chronograph_api, chronograph_system;
GRANT EXECUTE ON FUNCTION chronograph.lookup_oidc_user_v1(TEXT)
  TO chronograph_api, chronograph_system;
GRANT EXECUTE ON FUNCTION chronograph.lookup_worker_client_v1(TEXT)
  TO chronograph_api, chronograph_system;
GRANT EXECUTE ON FUNCTION chronograph.lookup_tenant_webhook_v1(TEXT)
  TO chronograph_api, chronograph_system;
