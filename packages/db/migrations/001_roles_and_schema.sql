-- 001_roles_and_schema.sql
-- Idempotently provisions Chronograph roles, schema, and migration tracking.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chronograph_migrator') THEN
    CREATE ROLE chronograph_migrator LOGIN PASSWORD 'chronograph_migrator_dev';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chronograph_api') THEN
    CREATE ROLE chronograph_api LOGIN NOBYPASSRLS PASSWORD 'chronograph_api_dev';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chronograph_system') THEN
    CREATE ROLE chronograph_system LOGIN BYPASSRLS PASSWORD 'chronograph_system_dev';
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
