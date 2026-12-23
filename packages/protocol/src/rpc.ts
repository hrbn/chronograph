import { z } from "zod";
import type { EncodedPayload } from "./codec.js";
import type { SerializedErrorEnvelope } from "./errors.js";
import type {
  ApprovalDecision,
  QuarantineDiff,
  QueueMode,
  TaskType,
  TimerKind,
  TraceContext,
  WorkflowEvent,
  WorkflowRunStatus,
} from "./events.js";

export const TraceContextSchema = z.object({
  traceparent: z.string().min(1),
  tracestate: z.string().optional(),
});

export const EncodedPayloadSchema = z.object({
  v: z.literal(1),
  encoding: z.literal("superjson"),
  data: z.unknown(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export const SerializedErrorEnvelopeSchema = z.object({
  name: z.string(),
  message: z.string(),
  code: z.string(),
  retryable: z.boolean(),
  stack: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const QuarantineDiffSchema = z.object({
  seq: z.number().int().nonnegative(),
  commandId: z.string(),
  expected: z.string(),
  actual: z.string(),
  originalBuildId: z.string().nullable(),
  replayBuildId: z.string().nullable(),
});

export const WorkflowCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("SCHEDULE_ACTIVITY"),
    commandId: z.string().min(1),
    activityName: z.string().min(1),
    queueName: z.string().min(1).optional(),
    input: EncodedPayloadSchema,
    maxAttempts: z.number().int().positive(),
    timeoutMs: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("START_TIMER"),
    commandId: z.string().min(1),
    timerKey: z.string().min(1),
    kind: z.enum(["SLEEP", "APPROVAL_TIMEOUT", "SIGNAL_TIMEOUT"]),
    fireAt: z.string().min(1),
  }),
  z.object({
    type: z.literal("CANCEL_TIMER"),
    commandId: z.string().min(1),
    scheduledSeq: z.number().int().positive(),
    timerKey: z.string().min(1),
    reason: z.string(),
  }),
  z.object({
    type: z.literal("CANCEL_ACTIVITY"),
    commandId: z.string().min(1),
    scheduledSeq: z.number().int().positive(),
    activityName: z.string().min(1),
    reason: z.string(),
  }),
  z.object({
    type: z.literal("REQUEST_APPROVAL"),
    commandId: z.string().min(1),
    approvalKey: z.string().min(1),
    requiredRole: z.string().min(1),
    requirePasskey: z.boolean(),
    payload: z.unknown(),
    expiresAt: z.string().nullable(),
  }),
  z.object({
    type: z.literal("RECORD_CLOCK"),
    commandId: z.string().min(1),
    isoTimestamp: z.string().min(1),
    epochMs: z.number().int(),
  }),
  z.object({
    type: z.literal("RECORD_UUID"),
    commandId: z.string().min(1),
    uuid: z.string().min(1),
  }),
  z.object({
    type: z.literal("RECORD_PATCH"),
    commandId: z.string().min(1),
    patchId: z.string().min(1),
    branchPath: z.string().min(1),
  }),
  z.object({
    type: z.literal("RESOLVE_RACE"),
    commandId: z.string().min(1),
    raceId: z.string().min(1),
    winnerBranchKey: z.string().min(1),
  }),
]);

export type WorkflowCommand = z.infer<typeof WorkflowCommandSchema>;

export interface ActivityMockSpec {
  output?: unknown;
  error?: string | undefined;
  invocationIndex?: number | undefined;
}

export type MockOverridesMap = Record<string, ActivityMockSpec | ActivityMockSpec[]>;

export interface ClaimedTask {
  id: string;
  tenantId: string;
  namespace: string;
  queueName: string;
  queueMode: QueueMode;
  taskType: TaskType;
  runId: string;
  workflowName: string;
  isShadow: boolean;
  mockOverrides: MockOverridesMap;
  scheduledSeq: number | null;
  commandId: string | null;
  activityName: string | null;
  payload: EncodedPayload;
  fenceToken: string;
  attempt: number;
  maxAttempts: number;
  timeoutMs?: number | undefined;
  activityInvocationIndex?: number | undefined;
  leasedUntil: string;
  lastSeq: number;
  scheduledAt?: string | undefined;
  serverNow?: string | undefined;
  traceContext: TraceContext | null;
}

export const ClaimTasksRequestSchema = z.object({
  queueName: z.string().min(1),
  taskType: z.enum(["WORKFLOW_TURN", "ACTIVITY"]),
  limit: z.number().int().min(1).max(20).default(5),
  leaseDurationMs: z.number().int().min(1_000).max(300_000).default(30_000),
  waitMs: z.number().int().min(0).max(20_000).default(10_000),
  workerId: z.string().min(1),
});

export type ClaimTasksRequest = z.infer<typeof ClaimTasksRequestSchema>;

export interface ClaimTasksResponse {
  tasks: ClaimedTask[];
}

export const HeartbeatTaskRequestSchema = z.object({
  fenceToken: z.string().min(1),
  leaseDurationMs: z.number().int().min(1_000).max(300_000).default(30_000),
  progress: z.unknown().optional(),
});

export type HeartbeatTaskRequest = z.infer<typeof HeartbeatTaskRequestSchema>;

export interface HeartbeatTaskResponse {
  ok: true;
  cancelled: boolean;
  leasedUntil: string;
}

export const CompleteActivityRequestSchema = z.object({
  taskType: z.literal("ACTIVITY"),
  fenceToken: z.string().min(1),
  workerBuildId: z.string().min(1),
  output: EncodedPayloadSchema,
  traceContext: TraceContextSchema.nullable().optional(),
});

export const CompleteTurnRequestSchema = z.object({
  taskType: z.literal("WORKFLOW_TURN"),
  fenceToken: z.string().min(1),
  expectedLastSeq: z.number().int().nonnegative(),
  workerBuildId: z.string().min(1),
  outcome: z.enum(["SUSPEND", "COMPLETE", "CONTINUE_AS_NEW", "FAIL", "QUARANTINE"]),
  commands: z.array(WorkflowCommandSchema).default([]),
  output: EncodedPayloadSchema.optional(),
  nextInput: EncodedPayloadSchema.optional(),
  error: SerializedErrorEnvelopeSchema.optional(),
  quarantineDiff: QuarantineDiffSchema.optional(),
  hasRaceResolution: z.boolean().default(false),
  traceContext: TraceContextSchema.nullable().optional(),
});

export const CompleteTaskRequestSchema = z.discriminatedUnion("taskType", [
  CompleteActivityRequestSchema,
  CompleteTurnRequestSchema,
]);

export type CompleteActivityRequest = z.infer<typeof CompleteActivityRequestSchema>;
export type CompleteTurnRequest = z.infer<typeof CompleteTurnRequestSchema>;
export type CompleteTaskRequest = z.infer<typeof CompleteTaskRequestSchema>;

export const FailTaskRequestSchema = z.object({
  fenceToken: z.string().min(1),
  workerBuildId: z.string().min(1),
  error: SerializedErrorEnvelopeSchema,
  retryable: z.boolean(),
});

export type FailTaskRequest = z.infer<typeof FailTaskRequestSchema>;

export const ReleaseTaskRequestSchema = z.object({
  fenceToken: z.string().min(1),
});

export type ReleaseTaskRequest = z.infer<typeof ReleaseTaskRequestSchema>;

export const WorkerTokenRequestSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  workerBuildId: z.string().min(1).default("dev"),
});

export type WorkerTokenRequest = z.infer<typeof WorkerTokenRequestSchema>;

export interface WorkerTokenResponse {
  accessToken: string;
  tokenType: "Bearer";
  expiresInSeconds: number;
  kid: string;
}

export const StartRunRequestSchema = z.object({
  workflowName: z.string().min(1),
  workflowId: z.string().min(1).optional(),
  namespace: z.string().min(1).default("default"),
  queueName: z.string().min(1).default("default"),
  idempotencyKey: z.string().min(1).optional(),
  input: EncodedPayloadSchema,
  traceContext: TraceContextSchema.nullable().optional(),
});

export type StartRunRequest = z.infer<typeof StartRunRequestSchema>;

export const SignalRunRequestSchema = z.object({
  signalName: z.string().min(1),
  idempotencyKey: z.string().min(1),
  namespace: z.string().min(1).default("default"),
  payload: EncodedPayloadSchema,
});

export type SignalRunRequest = z.infer<typeof SignalRunRequestSchema>;

export const ForkRunRequestSchema = z.object({
  forkedFromSeq: z.number().int().positive(),
  overrideSeq: z.number().int().positive().optional(),
  stepOverride: z.unknown().optional(),
  syntheticSignals: z
    .array(
      z.object({
        signalName: z.string().min(1),
        payload: z.unknown(),
      }),
    )
    .default([]),
  activityMocks: z
    .record(
      z.string(),
      z.union([
        z.object({
          output: z.unknown().optional(),
          error: z.string().optional(),
          invocationIndex: z.number().int().nonnegative().optional(),
        }),
        z.array(
          z.object({
            output: z.unknown().optional(),
            error: z.string().optional(),
            invocationIndex: z.number().int().nonnegative().optional(),
          }),
        ),
      ]),
    )
    .default({}),
  reason: z.string().optional(),
});

export type ForkRunRequest = z.infer<typeof ForkRunRequestSchema>;

export const ApprovalChallengeRequestSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
});

export const ApprovalDecideRequestSchema = z.object({
  challengeId: z.string().uuid().optional(),
  decision: z.enum(["APPROVED", "REJECTED"]),
  reason: z.string().max(1_000).optional(),
  assertion: z.unknown().optional(),
});

export interface WorkflowRunSummary {
  id: string;
  workflowId: string;
  tenantId: string;
  namespace: string;
  workflowName: string;
  queueName: string;
  status: WorkflowRunStatus;
  parentRunId: string | null;
  forkedFromSeq: number | null;
  isShadow: boolean;
  lastSeq: number;
  quarantineDiff: QuarantineDiff | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface RunEventsResponse {
  runId: string;
  events: WorkflowEvent[];
}

export interface DiffEntry {
  status: "MATCH" | "DIVERGED" | "LEFT_ONLY" | "RIGHT_ONLY";
  commandId: string | null;
  eventType: string;
  leftEvent: WorkflowEvent | null;
  rightEvent: WorkflowEvent | null;
}

export interface DiffResponse {
  leftRunId: string;
  rightRunId: string;
  entries: DiffEntry[];
}

export interface DemoWorkerInfo {
  taskId: string;
  taskArn: string;
  lastStatus: string;
  startedAt: string | null;
  containerName: string;
  activeLeaseCount: number;
}

export interface DemoWorkersResponse {
  enabled: boolean;
  cluster: string;
  serviceName: string;
  workers: DemoWorkerInfo[];
}

export type { ApprovalDecision, QuarantineDiff, QueueMode, SerializedErrorEnvelope, TaskType, TimerKind, TraceContext, WorkflowEvent, WorkflowRunStatus };
