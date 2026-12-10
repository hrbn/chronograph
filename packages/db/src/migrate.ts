import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function getMigrationsDir(): string {
  return path.resolve(__dirname, "../migrations");
}

async function reconcileMigratorRoleAndOwnership(client: pg.PoolClient): Promise<void> {
  // Idempotently harden chronograph_migrator (NOLOGIN, no password) and ensure it owns the
  // chronograph schema and any pre-existing tables/sequences from databases upgraded from
  // before 001_roles_and_schema.sql transferred ownership.
  await client.query(`
    DO $$
    DECLARE
      obj RECORD;
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chronograph_migrator') THEN
        ALTER ROLE chronograph_migrator NOLOGIN PASSWORD NULL;
        IF current_user <> 'chronograph_migrator' THEN
          EXECUTE format('GRANT chronograph_migrator TO %I', current_user);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chronograph_system') THEN
          GRANT chronograph_system TO chronograph_migrator;
          IF current_user <> 'chronograph_system' THEN
            EXECUTE format('GRANT chronograph_system TO %I', current_user);
          END IF;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'chronograph') THEN
          ALTER SCHEMA chronograph OWNER TO chronograph_migrator;
          FOR obj IN
            SELECT tablename AS name
            FROM pg_tables
            WHERE schemaname = 'chronograph' AND tableowner <> 'chronograph_migrator'
          LOOP
            EXECUTE format('ALTER TABLE chronograph.%I OWNER TO chronograph_migrator', obj.name);
          END LOOP;
          FOR obj IN
            SELECT sequencename AS name
            FROM pg_sequences
            WHERE schemaname = 'chronograph' AND sequenceowner <> 'chronograph_migrator'
          LOOP
            EXECUTE format('ALTER SEQUENCE chronograph.%I OWNER TO chronograph_migrator', obj.name);
          END LOOP;
        END IF;
      END IF;
    END
    $$;
  `);
}

export async function runMigrations(pool: pg.Pool, migrationsDir = getMigrationsDir()): Promise<string[]> {
  const client = await pool.connect();
  const appliedNow: string[] = [];
  let migratorReconciled = false;
  try {
    const files = (await readdir(migrationsDir))
      .filter((f) => f.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b));

    for (const file of files) {
      let alreadyApplied = false;
      try {
        const res = await client.query<{ version: string }>(
          "SELECT version FROM chronograph.schema_migrations WHERE version = $1",
          [file],
        );
        alreadyApplied = res.rows.length > 0;
      } catch {
        // schema_migrations does not exist before 001_roles_and_schema.sql
        alreadyApplied = false;
      }

      if (alreadyApplied) continue;

      if (!file.startsWith("001_") && !migratorReconciled) {
        await reconcileMigratorRoleAndOwnership(client);
        migratorReconciled = true;
      }

      const sql = await readFile(path.join(migrationsDir, file), "utf8");
      await client.query("BEGIN");
      try {
        // After 001 bootstraps roles and schema ownership, run all subsequent migrations
        // under the least-privilege NOLOGIN chronograph_migrator role so tables are owned by
        // chronograph_migrator (not a superuser).
        if (!file.startsWith("001_")) {
          await client.query("SET LOCAL ROLE chronograph_migrator");
        }
        await client.query(sql);
        await client.query(
          "INSERT INTO chronograph.schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING",
          [file],
        );
        await client.query("COMMIT");
        appliedNow.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }
    }
    return appliedNow;
  } finally {
    client.release();
  }
}
