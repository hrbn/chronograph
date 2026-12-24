import {
  defaultPayloadCodec,
  type PayloadCodec,
  type TraceContext,
  type WorkflowRunSummary,
} from "@hrbn/chronograph-protocol";
import { validateStandardSchema, type WorkflowDefinition } from "./define.js";

export interface ChronographClientOAuth2Options {
  clientId: string;
  clientSecret: string;
  /** Optional OAuth2 token endpoint URL; defaults to `${baseUrl}/v1/oauth/token` */
  tokenUrl?: string;
  /** Fraction of TTL elapsed before proactive background refresh (default 0.75, clamped to [0.2, 0.75]) */
  refreshFraction?: number;
}

export interface ChronographClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  /** Static tenant-scoped API key (`chg_live_...`), mutually exclusive with `oauth2` */
  apiKey?: string;
  /** OAuth2 `client_credentials` configuration, mutually exclusive with `apiKey` */
  oauth2?: ChronographClientOAuth2Options;
  codec?: PayloadCodec;
}

interface OAuthTokenState {
  getAccessToken(): Promise<string>;
  stop(): void;
}

function parseRetryAfterMs(header: string | null, nowMs: number): number {
  if (!header) return 0;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(60_000, Number(trimmed) * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(60_000, Math.max(0, parsedDate - nowMs));
  }
  return 0;
}

function createOAuth2TokenState(
  baseUrl: string,
  opts: ChronographClientOAuth2Options,
): OAuthTokenState {
  const tokenUrl = opts.tokenUrl ?? `${baseUrl}/v1/oauth/token`;
  const refreshFraction = Math.min(0.75, Math.max(0.2, opts.refreshFraction ?? 0.75));

  let cachedToken: string | null = null;
  let expiresAtMs = 0;
  let expirySkewMs = 0;
  let refreshAtMs = 0;
  let nextRefreshAttemptAtMs = 0;
  let consecutiveFailures = 0;
  let inFlight: Promise<string> | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const scheduleTimer = (delayMs: number) => {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (stopped) return;
    refreshTimer = setTimeout(() => {
      if (!stopped) {
        void fetchToken().catch(() => {
          // Backoff deadline and retry timer are recorded in fetchToken's catch path
        });
      }
    }, Math.max(100, delayMs));
    refreshTimer.unref?.();
  };

  // Singleflight coalescing prevents concurrent cold-start/expiry calls from bursting /v1/oauth/token
  const fetchToken = async (): Promise<string> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      let retryAfterMs = 0;
      try {
        const res = await fetch(tokenUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "client_credentials",
            client_id: opts.clientId,
            client_secret: opts.clientSecret,
          }),
        });
        if (!res.ok) {
          retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), Date.now());
          throw new Error(
            `ChronographClient OAuth2 token exchange failed (${res.status}): ${await res.text()}`,
          );
        }
        const data = (await res.json()) as { access_token?: string; expires_in?: number };
        if (!data.access_token || typeof data.access_token !== "string") {
          throw new Error("ChronographClient OAuth2 token response missing access_token");
        }
        const now = Date.now();
        const rawTtlSec =
          typeof data.expires_in === "number" &&
          Number.isFinite(data.expires_in) &&
          data.expires_in > 0
            ? data.expires_in
            : 900;
        const ttlMs = rawTtlSec * 1000;
        cachedToken = data.access_token;
        expiresAtMs = now + ttlMs;
        expirySkewMs = Math.min(2_000, Math.floor(ttlMs * 0.2));
        refreshAtMs = now + Math.floor(ttlMs * refreshFraction);
        consecutiveFailures = 0;
        nextRefreshAttemptAtMs = 0;
        scheduleTimer(Math.floor(ttlMs * refreshFraction));
        return data.access_token;
      } catch (err) {
        consecutiveFailures += 1;
        const expBackoffMs = Math.min(30_000, 1_000 * 2 ** Math.min(consecutiveFailures - 1, 5));
        const waitMs = Math.max(expBackoffMs, retryAfterMs);
        nextRefreshAttemptAtMs = Date.now() + waitMs;
        if (cachedToken !== null) {
          scheduleTimer(waitMs);
        }
        throw err;
      }
    })();
    try {
      return await inFlight;
    } finally {
      inFlight = null;
    }
  };

  return {
    async getAccessToken() {
      const now = Date.now();
      if (!cachedToken || now >= expiresAtMs - expirySkewMs) {
        return fetchToken();
      }
      if (now >= refreshAtMs && now >= nextRefreshAttemptAtMs && !inFlight) {
        void fetchToken().catch(() => {});
      }
      return cachedToken;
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

export class ChronographClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly apiKey?: string;
  private readonly oauth2?: OAuthTokenState;
  private readonly codec: PayloadCodec;

  constructor(opts: ChronographClientOptions) {
    if (opts.apiKey !== undefined && opts.oauth2 !== undefined) {
      throw new Error("ChronographClient cannot be configured with both apiKey and oauth2");
    }
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.headers = opts.headers ?? {};
    if (opts.apiKey !== undefined) {
      this.apiKey = opts.apiKey;
    }
    if (opts.oauth2 !== undefined) {
      this.oauth2 = createOAuth2TokenState(this.baseUrl, opts.oauth2);
    }
    this.codec = opts.codec ?? defaultPayloadCodec;
  }

  private async buildHeaders(extra?: Record<string, string>): Promise<Headers> {
    const headers = new Headers(extra);
    for (const [key, value] of Object.entries(this.headers)) {
      headers.set(key, value);
    }
    if (this.apiKey !== undefined) {
      headers.set("authorization", `Bearer ${this.apiKey}`);
    } else if (this.oauth2 !== undefined) {
      const token = await this.oauth2.getAccessToken();
      headers.set("authorization", `Bearer ${token}`);
    }
    return headers;
  }

  /** Stops any background OAuth2 token refresh timer. */
  close(): void {
    this.oauth2?.stop();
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
    const headers = await this.buildHeaders({ "content-type": "application/json" });
    const res = await fetch(`${this.baseUrl}/v1/runs`, {
      method: "POST",
      headers,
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
    const headers = await this.buildHeaders({ "content-type": "application/json" });
    const res = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(workflowId)}/signals`, {
      method: "POST",
      headers,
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
    const headers = await this.buildHeaders();
    const res = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(runId)}`, {
      headers,
    });
    if (!res.ok) throw new Error(`ChronographClient.getRun failed (${res.status}): ${await res.text()}`);
    return (await res.json()) as WorkflowRunSummary;
  }

  async cancel(runId: string, reason: string): Promise<void> {
    const headers = await this.buildHeaders({ "content-type": "application/json" });
    const res = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) throw new Error(`ChronographClient.cancel failed (${res.status}): ${await res.text()}`);
  }

  async unquarantine(runId: string, reason: string): Promise<void> {
    const headers = await this.buildHeaders({ "content-type": "application/json" });
    const res = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(runId)}/unquarantine`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) throw new Error(`ChronographClient.unquarantine failed (${res.status}): ${await res.text()}`);
  }
}
