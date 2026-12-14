import {
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import type {
  ApprovalDecision,
  DemoWorkerInfo,
  DemoWorkersResponse,
  DiffEntry,
  WebAuthnReceipt,
  WorkflowEvent,
  WorkflowRunStatus,
  WorkflowRunSummary,
} from "@hrbn/chronograph-protocol";

export type { DemoWorkerInfo, DemoWorkersResponse };

export interface AuthMeResponse {
  authenticated: boolean;
  userId: string;
  tenantId: string;
  email: string;
  roles: string[];
}

export interface UiConfigResponse {
  authMode: "dev" | "oidc";
  demoMode: boolean;
  oidcEnabled: boolean;
  oidcProviderName: string;
  passwordLoginEnabled: boolean;
  demoChaosEnabled: boolean;
  jaegerUiUrl: string;
}

export interface StartRunPayload {
  workflowName: string;
  workflowId?: string;
  namespace?: string;
  queueName?: string;
  idempotencyKey?: string;
  input: unknown;
}

export interface ApprovalItem {
  id: string;
  tenantId: string;
  runId: string;
  scheduledSeq: number;
  commandId: string;
  isShadow: boolean;
  requiredRole: string;
  requirePasskey: boolean;
  payload: unknown;
  payloadDigestHex: string;
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED";
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  webauthnReceipt: WebAuthnReceipt | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface DiffApiResponse {
  leftRunId: string;
  rightRunId: string;
  leftRun: WorkflowRunSummary;
  rightRun: WorkflowRunSummary;
  entries: DiffEntry[];
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };
  const res = await fetch(path, {
    credentials: "include",
    ...init,
    headers,
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // keep raw text
    }
    throw new Error(`${res.status}: ${msg}`);
  }
  return (text.length > 0 ? JSON.parse(text) : {}) as T;
}

export const api = {
  getUiConfig(): Promise<UiConfigResponse> {
    return apiJson<UiConfigResponse>("/v1/ui-config");
  },

  async getMe(): Promise<AuthMeResponse | null> {
    const res = await fetch("/v1/auth/me", { credentials: "include" });
    if (res.status === 401) return null;
    if (!res.ok) throw new Error(`Auth check failed (${res.status})`);
    return (await res.json()) as AuthMeResponse;
  },

  loginWithPassword(email: string, password: string): Promise<AuthMeResponse> {
    return apiJson<AuthMeResponse>("/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
  },

  logout(): Promise<{ ok: boolean }> {
    return apiJson<{ ok: boolean }>("/v1/auth/logout", { method: "POST" });
  },

  listRuns(params: { status?: WorkflowRunStatus | ""; workflowName?: string } = {}): Promise<{
    runs: WorkflowRunSummary[];
  }> {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.workflowName) qs.set("workflowName", params.workflowName);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiJson<{ runs: WorkflowRunSummary[] }>(`/v1/runs${suffix}`);
  },

  startRun(body: StartRunPayload): Promise<{ runId: string; outcome: string }> {
    return apiJson<{ runId: string; outcome: string }>("/v1/runs", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getRun(runId: string): Promise<WorkflowRunSummary> {
    return apiJson<WorkflowRunSummary>(`/v1/runs/${encodeURIComponent(runId)}`);
  },

  getRunEvents(runId: string): Promise<{ events: WorkflowEvent[] }> {
    return apiJson<{ events: WorkflowEvent[] }>(`/v1/runs/${encodeURIComponent(runId)}/events`);
  },

  cancelRun(runId: string, reason: string): Promise<{ canceled: boolean }> {
    return apiJson<{ canceled: boolean }>(`/v1/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
  },

  unquarantineRun(runId: string, reason: string): Promise<{ unquarantined: boolean }> {
    return apiJson<{ unquarantined: boolean }>(`/v1/runs/${encodeURIComponent(runId)}/unquarantine`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
  },

  forkRun(
    parentRunId: string,
    body: {
      forkedFromSeq: number;
      overrideSeq?: number;
      stepOverride?: unknown;
      syntheticSignals?: Array<{ signalName: string; payload: unknown }>;
      activityMocks?: Record<string, { output?: unknown; error?: string; invocationIndex?: number }>;
      reason?: string;
    },
  ): Promise<{ runId: string; parentRunId: string; forkedFromSeq: number; isShadow: boolean }> {
    return apiJson(`/v1/runs/${encodeURIComponent(parentRunId)}/fork`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  diffRuns(leftRunId: string, rightRunId: string): Promise<DiffApiResponse> {
    return apiJson<DiffApiResponse>(
      `/v1/runs/${encodeURIComponent(leftRunId)}/diff/${encodeURIComponent(rightRunId)}`,
    );
  },

  listApprovals(params: { status?: string; includeShadow?: boolean } = {}): Promise<{
    approvals: ApprovalItem[];
  }> {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.includeShadow) qs.set("includeShadow", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiJson<{ approvals: ApprovalItem[] }>(`/v1/approvals${suffix}`);
  },

  async enrollPasskey(): Promise<{ verified: boolean; credentialId: string }> {
    const { challengeId, options } = await apiJson<{
      challengeId: string;
      options: PublicKeyCredentialCreationOptionsJSON;
    }>("/v1/auth/webauthn/register/options", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const response = await startRegistration({ optionsJSON: options });
    return apiJson<{ verified: boolean; credentialId: string }>("/v1/auth/webauthn/register/verify", {
      method: "POST",
      body: JSON.stringify({ challengeId, response }),
    });
  },

  async decideApprovalWithPasskey(opts: {
    approvalId: string;
    decision: ApprovalDecision;
    reason?: string;
    requirePasskey: boolean;
  }): Promise<{ ok: boolean; decision: ApprovalDecision; receipt: WebAuthnReceipt | null }> {
    let challengeId: string | undefined;
    let assertion: unknown = undefined;

    if (opts.requirePasskey) {
      const challenge = await apiJson<{
        challengeId: string;
        payloadDigestHex: string;
        options: PublicKeyCredentialRequestOptionsJSON;
      }>(`/v1/approvals/${encodeURIComponent(opts.approvalId)}/challenge`, {
        method: "POST",
        body: JSON.stringify({ decision: opts.decision }),
      });
      challengeId = challenge.challengeId;
      assertion = await startAuthentication({ optionsJSON: challenge.options });
    }

    return apiJson(`/v1/approvals/${encodeURIComponent(opts.approvalId)}/decide`, {
      method: "POST",
      body: JSON.stringify({
        ...(challengeId !== undefined ? { challengeId } : {}),
        decision: opts.decision,
        ...(opts.reason ? { reason: opts.reason } : {}),
        ...(assertion !== undefined ? { assertion } : {}),
      }),
    });
  },

  listDemoWorkers(): Promise<DemoWorkersResponse> {
    return apiJson<DemoWorkersResponse>("/v1/demo/workers");
  },

  killDemoWorker(taskId: string): Promise<{ stopped: boolean; taskId: string; triggeredAt: string }> {
    return apiJson(`/v1/demo/workers/${encodeURIComponent(taskId)}/kill`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  },
};
