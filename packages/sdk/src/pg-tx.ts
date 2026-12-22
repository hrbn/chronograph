import { randomUUID } from "node:crypto";
import { defaultPayloadCodec, type PayloadCodec, type TraceContext } from "@chronograph/protocol";
import { validateStandardSchema, type WorkflowDefinition } from "./define.js";

/**
 * Minimal driver-agnostic SQL transaction executor interface.
 * Compatible with node-postgres (`pg.PoolClient`), Kysely transactions, Drizzle, etc.
 */
export interface SqlExecutor {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}

export function fromPg(client: {
  query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
}): SqlExecutor {
  return {
    async query<T extends Record<string, unknown>>(sql: string, params?: unknown[]) {
      const res = await client.query(sql, params);
      return { rows: res.rows as T[] };
    },
  };
}

export function fromKysely(trx: {
  executeQuery: <R>(compiledQuery: { sql: string; parameters: readonly unknown[] }) => Promise<{ rows: R[] }>;
}): SqlExecutor {
  return {
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const res = await trx.executeQuery<T>({ sql, parameters: params });
      return { rows: res.rows };
    },
  };
}

export interface StartTxOptions {
  tx: SqlExecutor;
  tenantId: string;
  namespace?: string;
  workflowId?: string;
  queueName?: string;
  idempotencyKey?: string | null;
  traceContext?: TraceContext | null;
  codec?: PayloadCodec;
}

export interface SignalTxOptions {
  tx: SqlExecutor;
  tenantId: string;
  namespace?: string;
  idempotencyKey: string;
  traceContext?: TraceContext | null;
  codec?: PayloadCodec;
}

/**
 * Initiates a workflow inside the caller's existing PostgreSQL transaction via
 * SECURITY DEFINER function `chronograph.start_run_v1` (zero dual-writes).
 */
export async function startWorkflowInTx<TInput, TOutput>(
  workflow: WorkflowDefinition<TInput, TOutput>,
  input: TInput,
  opts: StartTxOptions,
): Promise<{ runId: string | null; outcome: "CREATED" | "IDEMPOTENT_REPLAY" | "ACTIVE_CONFLICT" }> {
  const codec = opts.codec ?? defaultPayloadCodec;
  const validated = await validateStandardSchema(workflow.input, input, `workflow:${workflow.name}`);
  const encoded = codec.encode(validated);
  const workflowId = opts.workflowId ?? randomUUID();

  const res = await opts.tx.query<{ run_id: string | null; outcome: "CREATED" | "IDEMPOTENT_REPLAY" | "ACTIVE_CONFLICT" }>(
    `SELECT run_id, outcome
     FROM chronograph.start_run_v1($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::jsonb, $8::jsonb)`,
    [
      opts.tenantId,
      opts.namespace ?? "default",
      workflow.name,
      workflowId,
      opts.queueName ?? workflow.queue,
      opts.idempotencyKey ?? null,
      JSON.stringify(encoded),
      opts.traceContext ? JSON.stringify(opts.traceContext) : null,
    ],
  );
  const row = res.rows[0];
  if (!row) throw new Error("chronograph.start_run_v1 returned no rows");
  return { runId: row.run_id, outcome: row.outcome };
}

/**
 * Sends a workflow signal inside the caller's existing PostgreSQL transaction via
 * SECURITY DEFINER function `chronograph.signal_run_v1` (lock-free pending_signals inbox).
 */
export async function signalWorkflowInTx(
  workflowId: string,
  signalName: string,
  payload: unknown,
  opts: SignalTxOptions,
): Promise<{ signalId: string; duplicated: boolean }> {
  const codec = opts.codec ?? defaultPayloadCodec;
  const encoded = codec.encode(payload);

  const res = await opts.tx.query<{ signal_id: string; duplicated: boolean }>(
    `SELECT signal_id::text AS signal_id, duplicated
     FROM chronograph.signal_run_v1($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::jsonb, $7::jsonb)`,
    [
      opts.tenantId,
      opts.namespace ?? "default",
      workflowId,
      signalName,
      opts.idempotencyKey,
      JSON.stringify(encoded),
      opts.traceContext ? JSON.stringify(opts.traceContext) : null,
    ],
  );
  const row = res.rows[0];
  if (!row) throw new Error("chronograph.signal_run_v1 returned no rows");
  return { signalId: row.signal_id, duplicated: row.duplicated };
}
