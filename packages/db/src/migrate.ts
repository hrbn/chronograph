import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function getMigrationsDir(): string {
  return path.resolve(__dirname, "../migrations");
}

export async function runMigrations(pool: pg.Pool, migrationsDir = getMigrationsDir()): Promise<string[]> {
  const client = await pool.connect();
  const appliedNow: string[] = [];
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

      const sql = await readFile(path.join(migrationsDir, file), "utf8");
      await client.query("BEGIN");
      try {
        // After 001 bootstraps roles and schema ownership, run all subsequent migrations
        // under the least-privilege chronograph_migrator role so tables are owned by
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
