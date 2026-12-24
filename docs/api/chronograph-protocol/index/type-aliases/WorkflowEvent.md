[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / WorkflowEvent

# Type Alias: WorkflowEvent

```ts
type WorkflowEvent = 
  | BaseWorkflowEvent<"WORKFLOW_STARTED", {
  workflowName: string;
  workflowId: string;
  queueName: string;
  input: EncodedPayload;
}>
  | BaseWorkflowEvent<"WORKFLOW_TURN_STARTED", {
  turnTaskId: string;
  workerId: string;
}>
  | BaseWorkflowEvent<"WORKFLOW_TURN_COMPLETED", {
  commandCount: number;
}>
  | BaseWorkflowEvent<"ACTIVITY_SCHEDULED", {
  activityName: string;
  queueName: string;
  input: EncodedPayload;
  maxAttempts: number;
  timeoutMs?: number;
}>
  | BaseWorkflowEvent<"ACTIVITY_COMPLETED", {
  activityName: string;
  output: EncodedPayload;
  overrideMeta?: OverrideMeta;
}>
  | BaseWorkflowEvent<"ACTIVITY_FAILED", {
  activityName: string;
  attempt?: number;
  error: SerializedErrorEnvelope;
}>
  | BaseWorkflowEvent<"ACTIVITY_CANCEL_REQUESTED", {
  activityName: string;
  reason: string;
}>
  | BaseWorkflowEvent<"TIMER_STARTED", {
  timerKey: string;
  kind: TimerKind;
  fireAt: string;
}>
  | BaseWorkflowEvent<"TIMER_FIRED", {
  timerKey: string;
  kind: TimerKind;
  firedAt: string;
}>
  | BaseWorkflowEvent<"TIMER_CANCELED", {
  timerKey: string;
  reason: string;
}>
  | BaseWorkflowEvent<"SIGNAL_RECEIVED", {
  signalName: string;
  idempotencyKey: string;
  payload: EncodedPayload;
  synthetic?: boolean;
}>
  | BaseWorkflowEvent<"SIGNAL_TIMED_OUT", {
  signalName: string;
  timeoutKey: string;
}>
  | BaseWorkflowEvent<"APPROVAL_REQUESTED", {
  approvalId: string;
  approvalKey: string;
  requiredRole: string;
  requirePasskey: boolean;
  payload: unknown;
  expiresAt: string | null;
}>
  | BaseWorkflowEvent<"APPROVAL_RESOLVED", {
  approvalId: string;
  approvalKey: string;
  decision: ApprovalDecision;
  actorId: string;
  reason: string | null;
  receipt: WebAuthnReceipt | null;
}>
  | BaseWorkflowEvent<"APPROVAL_EXPIRED", {
  approvalId: string;
  approvalKey: string;
}>
  | BaseWorkflowEvent<"CLOCK_RECORDED", {
  isoTimestamp: string;
  epochMs: number;
}>
  | BaseWorkflowEvent<"UUID_RECORDED", {
  uuid: string;
}>
  | BaseWorkflowEvent<"PATCH_MARKER", {
  patchId: string;
  branchPath: string;
}>
  | BaseWorkflowEvent<"RACE_RESOLVED", {
  raceId: string;
  winnerBranchKey: string;
}>
  | BaseWorkflowEvent<"WORKFLOW_UNQUARANTINED", {
  actorId: string;
  reason: string;
}>
  | BaseWorkflowEvent<"WORKFLOW_COMPLETED", {
  output: EncodedPayload;
}>
  | BaseWorkflowEvent<"WORKFLOW_FAILED", {
  error: SerializedErrorEnvelope;
}>
  | BaseWorkflowEvent<"WORKFLOW_CANCELED", {
  actorId: string;
  reason: string;
}>
  | BaseWorkflowEvent<"WORKFLOW_CONTINUED_AS_NEW", {
  nextRunId: string;
  nextInput: EncodedPayload;
}>;
```

Defined in: [events.ts:72](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/events.ts#L72)
