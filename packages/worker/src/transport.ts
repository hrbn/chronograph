import { Agent, request } from "undici";
import type {
  ClaimTasksRequest,
  ClaimTasksResponse,
  CompleteActivityRequest,
  CompleteTurnRequest,
  FailTaskRequest,
  HeartbeatTaskRequest,
  HeartbeatTaskResponse,
  ReleaseTaskRequest,
  RunEventsResponse,
} from "@chronograph/protocol";

export interface WorkerTransport {
  claimTasks(req: ClaimTasksRequest): Promise<ClaimTasksResponse>;
  getRunEvents(runId: string, afterSeq?: number): Promise<RunEventsResponse>;
  heartbeatTask(taskId: string, req: HeartbeatTaskRequest): Promise<{ status: number; body?: HeartbeatTaskResponse }>;
  completeTask(taskId: string, req: CompleteActivityRequest | CompleteTurnRequest): Promise<{ status: number; body?: unknown }>;
  failTask(taskId: string, req: FailTaskRequest): Promise<{ status: number }>;
  releaseTask(taskId: string, req: ReleaseTaskRequest): Promise<{ status: number }>;
  close(): Promise<void>;
}

export interface HttpWorkerTransportOptions {
  baseUrl: string;
  getHeaders: () => Promise<Record<string, string>>;
}

export class HttpWorkerTransport implements WorkerTransport {
  private readonly baseUrl: string;
  private readonly getHeaders: () => Promise<Record<string, string>>;
  private readonly dispatcher: Agent;

  constructor(opts: HttpWorkerTransportOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.getHeaders = opts.getHeaders;
    this.dispatcher = new Agent({
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 60_000,
      connections: 32,
    });
  }

  private async jsonRequest<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body?: T }> {
    const authHeaders = await this.getHeaders();
    const res = await request(`${this.baseUrl}${path}`, {
      method,
      dispatcher: this.dispatcher,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...authHeaders,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.body.text();
    let parsed: T | undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        parsed = undefined;
      }
    }
    return { status: res.statusCode, ...(parsed !== undefined ? { body: parsed } : {}) };
  }

  async claimTasks(req: ClaimTasksRequest): Promise<ClaimTasksResponse> {
    const res = await this.jsonRequest<ClaimTasksResponse>("POST", "/v1/worker/tasks/claim", req);
    if (res.status !== 200 || !res.body) {
      throw new Error(`claimTasks failed with status ${res.status}`);
    }
    return res.body;
  }

  async getRunEvents(runId: string, afterSeq = 0): Promise<RunEventsResponse> {
    const qs = afterSeq > 0 ? `?after_seq=${afterSeq}` : "";
    const res = await this.jsonRequest<RunEventsResponse>(
      "GET",
      `/v1/worker/runs/${encodeURIComponent(runId)}/events${qs}`,
    );
    if (res.status !== 200 || !res.body) {
      throw new Error(`getRunEvents(${runId}) failed with status ${res.status}`);
    }
    return res.body;
  }

  async heartbeatTask(
    taskId: string,
    req: HeartbeatTaskRequest,
  ): Promise<{ status: number; body?: HeartbeatTaskResponse }> {
    return this.jsonRequest<HeartbeatTaskResponse>(
      "POST",
      `/v1/worker/tasks/${encodeURIComponent(taskId)}/heartbeat`,
      req,
    );
  }

  async completeTask(
    taskId: string,
    req: CompleteActivityRequest | CompleteTurnRequest,
  ): Promise<{ status: number; body?: unknown }> {
    return this.jsonRequest("POST", `/v1/worker/tasks/${encodeURIComponent(taskId)}/complete`, req);
  }

  async failTask(taskId: string, req: FailTaskRequest): Promise<{ status: number }> {
    const res = await this.jsonRequest("POST", `/v1/worker/tasks/${encodeURIComponent(taskId)}/fail`, req);
    return { status: res.status };
  }

  async releaseTask(taskId: string, req: ReleaseTaskRequest): Promise<{ status: number }> {
    const res = await this.jsonRequest("POST", `/v1/worker/tasks/${encodeURIComponent(taskId)}/release`, req);
    return { status: res.status };
  }

  async close(): Promise<void> {
    await this.dispatcher.close();
  }
}
