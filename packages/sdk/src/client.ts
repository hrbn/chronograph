import {
  defaultPayloadCodec,
  type PayloadCodec,
  type TraceContext,
  type WorkflowRunSummary,
} from "@chronograph/protocol";
import { validateStandardSchema, type WorkflowDefinition } from "./define.js";

export interface ChronographClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  codec?: PayloadCodec;
}

export class ChronographClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly codec: PayloadCodec;

  constructor(opts: ChronographClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.headers = opts.headers ?? {};
    this.codec = opts.codec ?? defaultPayloadCodec;
  }

  async start<TInput, TOutput>(
    workflow: WorkflowDefinition<TInput, TOutput>,
    input: TInput,
    opts: {
      workflowId?: string;
      namespace?: string;
      queueName?: string;
      idempotencyKey?: string;
      traceContext?: TraceContext | null;
    } = {},
  ): Promise<{ runId: string; outcome: string }> {
    const validated = await validateStandardSchema(workflow.input, input, `workflow:${workflow.name}`);
    const res = await fetch(`${this.baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({
        workflowName: workflow.name,
        workflowId: opts.workflowId,
        namespace: opts.namespace ?? "default",
        queueName: opts.queueName ?? workflow.queue,
        idempotencyKey: opts.idempotencyKey,
        input: this.codec.encode(validated),
        traceContext: opts.traceContext ?? null,
      }),
    });
    if (!res.ok) throw new Error(`ChronographClient.start failed (${res.status}): ${await res.text()}`);
    return (await res.json()) as { runId: string; outcome: string };
  }

  async signal(
    workflowId: string,
    signalName: string,
    payload: unknown,
    opts: { idempotencyKey: string; namespace?: string },
  ): Promise<{ signalId: string; duplicated: boolean }> {
    const res = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(workflowId)}/signals`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({
        signalName,
        idempotencyKey: opts.idempotencyKey,
        namespace: opts.namespace ?? "default",
        payload: this.codec.encode(payload),
      }),
    });
    if (!res.ok) throw new Error(`ChronographClient.signal failed (${res.status}): ${await res.text()}`);
    return (await res.json()) as { signalId: string; duplicated: boolean };
  }

  async getRun(runId: string): Promise<WorkflowRunSummary> {
    const res = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(runId)}`, {
      headers: this.headers,
    });
    if (!res.ok) throw new Error(`ChronographClient.getRun failed (${res.status}): ${await res.text()}`);
    return (await res.json()) as WorkflowRunSummary;
  }

  async cancel(runId: string, reason: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) throw new Error(`ChronographClient.cancel failed (${res.status}): ${await res.text()}`);
  }

  async unquarantine(runId: string, reason: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(runId)}/unquarantine`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) throw new Error(`ChronographClient.unquarantine failed (${res.status}): ${await res.text()}`);
  }
}
