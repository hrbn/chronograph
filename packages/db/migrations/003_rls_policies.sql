-- 003_rls_policies.sql
-- Enables FORCE ROW LEVEL SECURITY on all tenant-scoped tables and grants least-privilege access.

GRANT USAGE ON SCHEMA chronograph TO chronograph_api, chronograph_system;

GRANT SELECT ON chronograph.tenants TO chronograph_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  chronograph.users,
  chronograph.tenant_memberships,
  chronograph.webauthn_credentials,
  chronograph.webauthn_challenges,
  chronograph.workflow_runs,
  chronograph.run_fork_segments,
  chronograph.pending_signals,
  chronograph.task_queue,
  chronograph.dead_letter_tasks,
  chronograph.timers,
  chronograph.approval_requests
TO chronograph_api;

-- Append-only permissions on workflow_events
GRANT SELECT, INSERT ON chronograph.workflow_events TO chronograph_api;

GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA chronograph TO chronograph_system;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA chronograph TO chronograph_api, chronograph_system;

-- Enable & force fail-closed RLS on every tenant-scoped table
DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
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
    'approval_requests'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE chronograph.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE chronograph.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON chronograph.%I ' ||
      'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) ' ||
      'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      tbl, tbl
    );
  END LOOP;
END
$$;
