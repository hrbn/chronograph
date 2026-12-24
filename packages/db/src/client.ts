import pg from "pg";

let poolWaitObserver: ((seconds: number) => void) | null = null;

export function setDbPoolWaitObserver(observer: ((seconds: number) => void) | null): void {
  poolWaitObserver = observer;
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
