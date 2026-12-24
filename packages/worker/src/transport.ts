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
  WorkerTokenResponse,
} from "@hrbn/chronograph-protocol";

export interface WorkerTransport {
  claimTasks(req: ClaimTasksRequest): Promise<ClaimTasksResponse>;
  getRunEvents(runId: string, afterSeq?: number): Promise<RunEventsResponse>;
  heartbeatTask(taskId: string, req: HeartbeatTaskRequest): Promise<{ status: number; body?: HeartbeatTaskResponse }>;
  completeTask(taskId: string, req: CompleteActivityRequest | CompleteTurnRequest): Promise<{ status: number; body?: unknown }>;
  failTask(taskId: string, req: FailTaskRequest): Promise<{ status: number }>;
  releaseTask(taskId: string, req: ReleaseTaskRequest): Promise<{ status: number }>;
  close(): Promise<void>;
}

export interface ClientCredentialsAuthOptions {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  workerBuildId?: string;
  /** Fraction of TTL elapsed before proactive background refresh (default 0.75) */
  refreshFraction?: number;
}

export interface WorkerAuthProvider {
  getHeaders(): Promise<Record<string, string>>;
  stop(): void;
}

/**
 * Exchanges worker client credentials at POST /v1/worker/auth/token for short-lived Ed25519 JWTs
 * and proactively refreshes in the background at <= 75% TTL so long-running activities stay authenticated.
 */
export function createClientCredentialsAuthProvider(
  opts: ClientCredentialsAuthOptions,
): WorkerAuthProvider {
  const baseUrl = opts.baseUrl.replace(/\/$/, "");
  const refreshFraction = Math.min(0.75, Math.max(0.2, opts.refreshFraction ?? 0.75));
  const workerBuildId = opts.workerBuildId ?? "dev";

  let cachedToken: string | null = null;
  let expiresAtMs = 0;
  let refreshAtMs = 0;
  let inFlightFetch: Promise<string> | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const scheduleRefresh = (ttlMs: number) => {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (stopped) return;
    const delayMs = Math.max(1_000, Math.floor(ttlMs * refreshFraction));
    refreshTimer = setTimeout(() => {
      if (!stopped) {
        void fetchToken().catch(() => {
          // Next getHeaders() call will retry synchronously if background refresh failed
        });
      }
    }, delayMs);
    refreshTimer.unref?.();
  };

  const fetchToken = async (): Promise<string> => {
    if (inFlightFetch) return inFlightFetch;
    inFlightFetch = (async () => {
      const res = await request(`${baseUrl}/v1/worker/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientId: opts.clientId,
          clientSecret: opts.clientSecret,
          workerBuildId,
        }),
      });
      const text = await res.body.text();
      if (res.statusCode !== 200) {
        throw new Error(`Worker token exchange failed (${res.statusCode}): ${text}`);
      }
      const data = JSON.parse(text) as WorkerTokenResponse;
      const now = Date.now();
      const ttlMs = Math.max(5_000, data.expiresInSeconds * 1000);
      cachedToken = data.accessToken;
      expiresAtMs = now + ttlMs;
      refreshAtMs = now + Math.floor(ttlMs * refreshFraction);
      scheduleRefresh(ttlMs);
      return data.accessToken;
    })();
    try {
      return await inFlightFetch;
    } finally {
      inFlightFetch = null;
    }
  };

  return {
    async getHeaders() {
      const now = Date.now();
      if (!cachedToken || now >= expiresAtMs - 2_000) {
        const token = await fetchToken();
        return { authorization: `Bearer ${token}` };
      }
      if (now >= refreshAtMs && !inFlightFetch) {
        void fetchToken().catch(() => {});
      }
      return { authorization: `Bearer ${cachedToken}` };
    },
    stop() {
      stopped = true;
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
    },
  };
}

export interface HttpWorkerTransportOptions {
  baseUrl: string;
  getHeaders: () => Promise<Record<string, string>>;
  onClose?: () => void;
}

export class HttpWorkerTransport implements WorkerTransport {
  private readonly baseUrl: string;
  private readonly getHeaders: () => Promise<Record<string, string>>;
  private readonly onClose?: () => void;
  private readonly dispatcher: Agent;

  constructor(opts: HttpWorkerTransportOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.getHeaders = opts.getHeaders;
    if (opts.onClose !== undefined) {
      this.onClose = opts.onClose;
    }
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
    this.onClose?.();
    await this.dispatcher.close();
  }
}
