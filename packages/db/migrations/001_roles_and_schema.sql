-- 001_roles_and_schema.sql
-- Idempotently provisions Chronograph roles, schema, and migration tracking.
-- Compatible with both superuser PostgreSQL and managed non-superuser RDS (CREATEROLE NOBYPASSRLS).
-- Roles are created NOLOGIN with no default password; deployments must explicitly enable LOGIN
-- and set credentials via deployment secrets / `chronograph-admin setup-roles`.

DO $$
DECLARE
  v_can_bypassrls BOOLEAN;
BEGIN
  SELECT (rolsuper OR rolbypassrls) INTO v_can_bypassrls
  FROM pg_roles
  WHERE rolname = current_user;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chronograph_migrator') THEN
    CREATE ROLE chronograph_migrator NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chronograph_api') THEN
    CREATE ROLE chronograph_api NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chronograph_system') THEN
    IF COALESCE(v_can_bypassrls, false) THEN
      CREATE ROLE chronograph_system NOLOGIN BYPASSRLS;
    ELSE
      CREATE ROLE chronograph_system NOLOGIN NOBYPASSRLS;
    END IF;
  END IF;

  -- Under PostgreSQL 16/17 non-superuser CREATEROLE, explicit role membership is required
  -- BEFORE ALTER SCHEMA/TABLE ... OWNER TO chronograph_migrator and SET LOCAL ROLE.
  IF current_user <> 'chronograph_migrator' THEN
    EXECUTE format('GRANT chronograph_migrator TO %I', current_user);
  END IF;
  IF current_user <> 'chronograph_system' THEN
    EXECUTE format('GRANT chronograph_system TO %I', current_user);
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS chronograph;
ALTER SCHEMA chronograph OWNER TO chronograph_migrator;
GRANT USAGE, CREATE ON SCHEMA chronograph TO chronograph_system;
GRANT chronograph_system TO chronograph_migrator;

CREATE TABLE IF NOT EXISTS chronograph.schema_migrations (
  version    TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE chronograph.schema_migrations OWNER TO chronograph_migrator;
