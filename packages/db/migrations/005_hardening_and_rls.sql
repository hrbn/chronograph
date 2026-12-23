-- 005_hardening_and_rls.sql
-- Hardens tenant secret isolation, enables FORCE RLS on worker_clients,
-- and returns RETRYABLE_CONFLICT on READ COMMITTED visibility lag in start_run_v1.

REVOKE SELECT ON chronograph.tenants FROM chronograph_api;

ALTER TABLE chronograph.worker_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE chronograph.worker_clients FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_worker_clients ON chronograph.worker_clients;
CREATE POLICY tenant_isolation_worker_clients ON chronograph.worker_clients
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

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

      IF v_existing_id IS NULL THEN
        RETURN QUERY SELECT NULL::UUID, 'RETRYABLE_CONFLICT'::TEXT;
        RETURN;
      END IF;

      RETURN QUERY SELECT v_existing_id, 'ACTIVE_CONFLICT'::TEXT;
      RETURN;
  END;
END;
$$;

ALTER FUNCTION chronograph.start_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB)
  OWNER TO chronograph_system;
REVOKE ALL ON FUNCTION chronograph.start_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chronograph.start_run_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB)
  TO chronograph_api, chronograph_system;
