import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { ActivityDescriptor, WorkflowContext } from "@chronograph/core";
import { NonRetryableError } from "@chronograph/protocol";

export interface ActivityContext {
  readonly idempotencyKey: string;
  readonly attempt: number;
  readonly runId: string;
  readonly scheduledSeq: number;
  readonly signal: AbortSignal;
  heartbeat(progress?: unknown): Promise<void>;
}

export interface ActivityDefinition<TInput = unknown, TOutput = unknown>
  extends ActivityDescriptor<TInput, TOutput> {
  readonly input: StandardSchemaV1<unknown, TInput>;
  readonly output?: StandardSchemaV1<unknown, TOutput>;
  readonly run: (ctx: ActivityContext, input: TInput) => Promise<TOutput>;
}

export interface AnyActivityDefinition extends ActivityDescriptor<unknown, unknown> {
  readonly input: StandardSchemaV1<unknown, unknown>;
  readonly output?: StandardSchemaV1<unknown, unknown>;
  readonly run: (ctx: ActivityContext, input: never) => Promise<unknown>;
}

export interface WorkflowDefinition<TInput = unknown, TOutput = unknown> {
  readonly name: string;
  readonly queue: string;
  readonly input: StandardSchemaV1<unknown, TInput>;
  readonly output?: StandardSchemaV1<unknown, TOutput>;
  readonly run: (ctx: WorkflowContext, input: TInput) => Promise<TOutput>;
}

export interface AnyWorkflowDefinition {
  readonly name: string;
  readonly queue: string;
  readonly input: StandardSchemaV1<unknown, unknown>;
  readonly output?: StandardSchemaV1<unknown, unknown>;
  readonly run: (ctx: WorkflowContext, input: never) => Promise<unknown>;
}

export function defineActivity<TInput, TOutput>(opts: {
  name: string;
  queue?: string;
  allowInShadow?: boolean;
  retry?: { maxAttempts?: number };
  timeoutMs?: number;
  input: StandardSchemaV1<unknown, TInput>;
  output?: StandardSchemaV1<unknown, TOutput>;
  run: (ctx: ActivityContext, input: TInput) => Promise<TOutput>;
}): ActivityDefinition<TInput, TOutput> {
  return {
    name: opts.name,
    ...(opts.queue !== undefined ? { queue: opts.queue } : {}),
    allowInShadow: opts.allowInShadow ?? false,
    ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    input: opts.input,
    ...(opts.output !== undefined ? { output: opts.output } : {}),
    run: opts.run,
  };
}

export function defineWorkflow<TInput, TOutput>(opts: {
  name: string;
  queue?: string;
  input: StandardSchemaV1<unknown, TInput>;
  output?: StandardSchemaV1<unknown, TOutput>;
  run: (ctx: WorkflowContext, input: TInput) => Promise<TOutput>;
}): WorkflowDefinition<TInput, TOutput> {
  return {
    name: opts.name,
    queue: opts.queue ?? "default",
    input: opts.input,
    ...(opts.output !== undefined ? { output: opts.output } : {}),
    run: opts.run,
  };
}

export async function validateStandardSchema<T>(
  schema: StandardSchemaV1<unknown, T>,
  value: unknown,
  label: string,
): Promise<T> {
  const result = await schema["~standard"].validate(value);
  if (result.issues) {
    const summary = result.issues
      .map((i) => `${(i.path ?? []).map((p) => String(typeof p === "object" && "key" in p ? p.key : p)).join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new NonRetryableError(`Schema validation failed for ${label}: ${summary}`, {
      issues: result.issues.map((i) => ({ message: i.message })),
    });
  }
  return result.value;
}
