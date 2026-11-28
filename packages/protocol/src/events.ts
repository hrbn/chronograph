import type { EncodedPayload } from "./codec.js";
import type { SerializedErrorEnvelope } from "./errors.js";

export interface TraceContext {
  traceparent: string;
  tracestate?: string | undefined;
}

export type WorkflowRunStatus =
  | "RUNNING"
  | "SUSPENDED"
  | "COMPLETED"
  | "FAILED"
  | "CANCELED"
  | "CONTINUED_AS_NEW"
  | "QUARANTINED_NONDETERMINISM";

export type QueueMode = "live" | "shadow";
export type TaskType = "WORKFLOW_TURN" | "ACTIVITY";
export type TimerKind = "SLEEP" | "APPROVAL_TIMEOUT" | "SIGNAL_TIMEOUT";
export type ApprovalDecision = "APPROVED" | "REJECTED";

export interface QuarantineDiff {
  seq: number;
  commandId: string;
  expected: string;
  actual: string;
  originalBuildId: string | null;
  replayBuildId: string | null;
}

export interface WebAuthnReceipt {
  nonce: string;
  approvalId: string;
  runId: string;
  scheduledSeq: number;
  decision: ApprovalDecision;
  payloadDigest: string;
  rpId: string;
  origin: string;
  credentialId: string;
  publicKeyBase64Url: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
  signCount: number;
  userVerified: boolean;
  backupEligible: boolean;
  backupState: boolean;
}

export interface OverrideMeta {
  overriddenByUserId: string;
  overriddenAt: string;
  reason?: string;
}

interface BaseWorkflowEvent<TType extends string, TPayload> {
  runId: string;
  seq: number;
  tenantId: string;
  eventType: TType;
  commandId: string | null;
  scheduledSeq: number | null;
  workerBuildId: string | null;
  payload: TPayload;
  traceContext: TraceContext | null;
  createdAt: string;
}

export type WorkflowEvent =
  | BaseWorkflowEvent<"WORKFLOW_STARTED", { workflowName: string; workflowId: string; queueName: string; input: EncodedPayload }>
  | BaseWorkflowEvent<"WORKFLOW_TURN_STARTED", { turnTaskId: string; workerId: string }>
  | BaseWorkflowEvent<"WORKFLOW_TURN_COMPLETED", { commandCount: number }>
  | BaseWorkflowEvent<"ACTIVITY_SCHEDULED", { activityName: string; queueName: string; input: EncodedPayload; maxAttempts: number; timeoutMs: number }>
  | BaseWorkflowEvent<"ACTIVITY_COMPLETED", { activityName: string; output: EncodedPayload; overrideMeta?: OverrideMeta }>
  | BaseWorkflowEvent<"ACTIVITY_FAILED", { activityName: string; error: SerializedErrorEnvelope }>
  | BaseWorkflowEvent<"ACTIVITY_CANCEL_REQUESTED", { activityName: string; reason: string }>
  | BaseWorkflowEvent<"TIMER_STARTED", { timerKey: string; kind: TimerKind; fireAt: string }>
  | BaseWorkflowEvent<"TIMER_FIRED", { timerKey: string; kind: TimerKind; firedAt: string }>
  | BaseWorkflowEvent<"TIMER_CANCELED", { timerKey: string; reason: string }>
  | BaseWorkflowEvent<"SIGNAL_RECEIVED", { signalName: string; idempotencyKey: string; payload: EncodedPayload; synthetic?: boolean }>
  | BaseWorkflowEvent<"SIGNAL_TIMED_OUT", { signalName: string; timeoutKey: string }>
  | BaseWorkflowEvent<"APPROVAL_REQUESTED", { approvalId: string; approvalKey: string; requiredRole: string; requirePasskey: boolean; payload: unknown; expiresAt: string | null }>
  | BaseWorkflowEvent<"APPROVAL_RESOLVED", { approvalId: string; approvalKey: string; decision: ApprovalDecision; actorId: string; reason: string | null; receipt: WebAuthnReceipt | null }>
  | BaseWorkflowEvent<"APPROVAL_EXPIRED", { approvalId: string; approvalKey: string }>
  | BaseWorkflowEvent<"CLOCK_RECORDED", { isoTimestamp: string; epochMs: number }>
  | BaseWorkflowEvent<"UUID_RECORDED", { uuid: string }>
  | BaseWorkflowEvent<"PATCH_MARKER", { patchId: string; branchPath: string }>
  | BaseWorkflowEvent<"RACE_RESOLVED", { raceId: string; winnerBranchKey: string }>
  | BaseWorkflowEvent<"WORKFLOW_UNQUARANTINED", { actorId: string; reason: string }>
  | BaseWorkflowEvent<"WORKFLOW_COMPLETED", { output: EncodedPayload }>
  | BaseWorkflowEvent<"WORKFLOW_FAILED", { error: SerializedErrorEnvelope }>
  | BaseWorkflowEvent<"WORKFLOW_CANCELED", { actorId: string; reason: string }>
  | BaseWorkflowEvent<"WORKFLOW_CONTINUED_AS_NEW", { nextRunId: string; nextInput: EncodedPayload }>;

export type WorkflowEventType = WorkflowEvent["eventType"];

export const WORKFLOW_EVENT_TYPES = [
  "WORKFLOW_STARTED",
  "WORKFLOW_TURN_STARTED",
  "WORKFLOW_TURN_COMPLETED",
  "ACTIVITY_SCHEDULED",
  "ACTIVITY_COMPLETED",
  "ACTIVITY_FAILED",
  "ACTIVITY_CANCEL_REQUESTED",
  "TIMER_STARTED",
  "TIMER_FIRED",
  "TIMER_CANCELED",
  "SIGNAL_RECEIVED",
  "SIGNAL_TIMED_OUT",
  "APPROVAL_REQUESTED",
  "APPROVAL_RESOLVED",
  "APPROVAL_EXPIRED",
  "CLOCK_RECORDED",
  "UUID_RECORDED",
  "PATCH_MARKER",
  "RACE_RESOLVED",
  "WORKFLOW_UNQUARANTINED",
  "WORKFLOW_COMPLETED",
  "WORKFLOW_FAILED",
  "WORKFLOW_CANCELED",
  "WORKFLOW_CONTINUED_AS_NEW",
] as const satisfies readonly WorkflowEventType[];

export const TENANT_ROLES = [
  "viewer",
  "operator",
  "finance_approver",
  "tenant_admin",
] as const;

export type TenantRole = (typeof TENANT_ROLES)[number];

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}
