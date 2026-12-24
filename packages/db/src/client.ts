import pg from "pg";

let poolWaitObserver: ((seconds: number) => void) | null = null;

export function setDbPoolWaitObserver(observer: ((seconds: number) => void) | null): void {
  poolWaitObserver = observer;
}

export function buildPostgresUrl(opts: {
  host: string;
  port?: number | string | undefined;
  database: string;
  user: string;
  password: string;
}): string {
  const port = opts.port !== undefined && String(opts.port).trim() !== "" ? String(opts.port).trim() : "5432";
  const host = opts.host.includes(":") && !opts.host.startsWith("[") ? `[${opts.host}]` : opts.host;
  return `postgres://${encodeURIComponent(opts.user)}:${encodeURIComponent(opts.password)}@${host}:${port}/${encodeURIComponent(opts.database)}`;
}

/**
 * Resolves a PostgreSQL connection URL from either a direct `DATABASE_URL_*` environment
 * variable or separate `DB_HOST` / `DB_PORT` / `DB_NAME` / user / password variables (safely
 * percent-encoding credentials containing URI delimiters).
 */
export function resolvePostgresUrlFromEnv(
  env: NodeJS.ProcessEnv,
  opts: {
    urlKey?: string;
    userKey: string;
    defaultUser?: string;
    passwordKey: string;
  },
): string | undefined {
  if (opts.urlKey) {
    const direct = env[opts.urlKey]?.trim();
    if (direct) return direct;
  }
  const host = env.DB_HOST?.trim();
  const database = env.DB_NAME?.trim();
  const user = env[opts.userKey]?.trim() || opts.defaultUser;
  const password = env[opts.passwordKey];
  if (host && database && user && typeof password === "string" && password.length > 0) {
    return buildPostgresUrl({ host, port: env.DB_PORT, database, user, password });
  }
  return undefined;
}

export function createPgPool(connectionString: string, max = 20): pg.Pool {
  return new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}

async function connectObserved(pool: pg.Pool): Promise<pg.PoolClient> {
  const startedAt = performance.now();
  const client = await pool.connect();
  if (poolWaitObserver) {
    poolWaitObserver((performance.now() - startedAt) / 1000);
  }
  return client;
}

/**
 * Executes a callback inside a PostgreSQL transaction with transaction-local
 * `app.tenant_id` set (safe under PgBouncer transaction pooling and FORCE RLS).
 *
 * Global 6-table lock order invariant across all state-mutating transactions:
 *   1. workflow_runs (FOR UPDATE, ordered by id ASC in batch ops)
 *   2. approval_requests
 *   3. timers
 *   4. pending_signals
 *   5. task_queue / dead_letter_tasks
 *   6. workflow_events (append-only after last_seq lock is held)
 */
export async function withTenantTx<T>(
  pool: pg.Pool,
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await connectObserved(pool);
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export type DbSessionRole = "chronograph_system" | "chronograph_migrator";

const ALLOWED_SESSION_ROLES = new Set<DbSessionRole>([
  "chronograph_system",
  "chronograph_migrator",
]);

/**
 * Executes a callback inside a PostgreSQL transaction under `SET LOCAL ROLE <role>`
 * (e.g., `chronograph_system` for FORCE RLS admin writes or `chronograph_migrator` for
 * `db_role_tenants` mutations) using the observed connection helper.
 */
export async function withRoleTx<T>(
  pool: pg.Pool,
  role: DbSessionRole,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (!ALLOWED_SESSION_ROLES.has(role)) {
    throw new Error(`Unsupported session role: ${String(role)}`);
  }
  const client = await connectObserved(pool);
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL ROLE ${role}`);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function withSystemTx<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await connectObserved(pool);
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
