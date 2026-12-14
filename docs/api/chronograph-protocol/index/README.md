[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-protocol](../README.md) / index

# index

## Classes

| Class | Description |
| ------ | ------ |
| [ChronographError](classes/ChronographError.md) | - |
| [NonRetryableError](classes/NonRetryableError.md) | - |
| [ActivityFailureError](classes/ActivityFailureError.md) | - |
| [ApprovalExpiredError](classes/ApprovalExpiredError.md) | - |
| [SignalTimeoutError](classes/SignalTimeoutError.md) | - |
| [UnmockedShadowActivityError](classes/UnmockedShadowActivityError.md) | - |
| [NonDeterminismError](classes/NonDeterminismError.md) | - |
| [ActivityTimeoutError](classes/ActivityTimeoutError.md) | - |
| [PayloadTooLargeError](classes/PayloadTooLargeError.md) | - |
| [ForkValidationError](classes/ForkValidationError.md) | - |
| [AdminValidationError](classes/AdminValidationError.md) | - |

## Interfaces

| Interface | Description |
| ------ | ------ |
| [EncodedPayload](interfaces/EncodedPayload.md) | - |
| [PayloadCodec](interfaces/PayloadCodec.md) | - |
| [ApprovalChallengeInput](interfaces/ApprovalChallengeInput.md) | - |
| [SerializedErrorEnvelope](interfaces/SerializedErrorEnvelope.md) | - |
| [TraceContext](interfaces/TraceContext.md) | - |
| [QuarantineDiff](interfaces/QuarantineDiff.md) | - |
| [WebAuthnReceipt](interfaces/WebAuthnReceipt.md) | - |
| [OverrideMeta](interfaces/OverrideMeta.md) | - |
| [BaseWorkflowEvent](interfaces/BaseWorkflowEvent.md) | - |
| [ActivityMockSpec](interfaces/ActivityMockSpec.md) | - |
| [ClaimedTask](interfaces/ClaimedTask.md) | - |
| [ClaimTasksResponse](interfaces/ClaimTasksResponse.md) | - |
| [HeartbeatTaskResponse](interfaces/HeartbeatTaskResponse.md) | - |
| [WorkerTokenResponse](interfaces/WorkerTokenResponse.md) | - |
| [WorkflowRunSummary](interfaces/WorkflowRunSummary.md) | - |
| [RunEventsResponse](interfaces/RunEventsResponse.md) | - |
| [DiffEntry](interfaces/DiffEntry.md) | - |
| [DiffResponse](interfaces/DiffResponse.md) | - |
| [DemoWorkerInfo](interfaces/DemoWorkerInfo.md) | - |
| [DemoWorkersResponse](interfaces/DemoWorkersResponse.md) | - |
| [ActivityDescriptor](interfaces/ActivityDescriptor.md) | - |
| [ActivityCallOptions](interfaces/ActivityCallOptions.md) | - |
| [StandardSchemaLike](interfaces/StandardSchemaLike.md) | - |
| [WaitForSignalOptions](interfaces/WaitForSignalOptions.md) | - |
| [WaitForApprovalOptions](interfaces/WaitForApprovalOptions.md) | - |
| [ApprovalResult](interfaces/ApprovalResult.md) | - |
| [WorkflowContext](interfaces/WorkflowContext.md) | - |

## Type Aliases

| Type Alias | Description |
| ------ | ------ |
| [WorkflowRunStatus](type-aliases/WorkflowRunStatus.md) | - |
| [QueueMode](type-aliases/QueueMode.md) | - |
| [TaskType](type-aliases/TaskType.md) | - |
| [TimerKind](type-aliases/TimerKind.md) | - |
| [ApprovalDecision](type-aliases/ApprovalDecision.md) | - |
| [WorkflowEvent](type-aliases/WorkflowEvent.md) | - |
| [WorkflowEventType](type-aliases/WorkflowEventType.md) | - |
| [TenantRole](type-aliases/TenantRole.md) | - |
| [StartRunOutcome](type-aliases/StartRunOutcome.md) | - |
| [WorkflowCommand](type-aliases/WorkflowCommand.md) | - |
| [MockOverridesMap](type-aliases/MockOverridesMap.md) | - |
| [ClaimTasksRequest](type-aliases/ClaimTasksRequest.md) | - |
| [HeartbeatTaskRequest](type-aliases/HeartbeatTaskRequest.md) | - |
| [CompleteActivityRequest](type-aliases/CompleteActivityRequest.md) | - |
| [CompleteTurnRequest](type-aliases/CompleteTurnRequest.md) | - |
| [CompleteTaskRequest](type-aliases/CompleteTaskRequest.md) | - |
| [FailTaskRequest](type-aliases/FailTaskRequest.md) | - |
| [ReleaseTaskRequest](type-aliases/ReleaseTaskRequest.md) | - |
| [WorkerTokenRequest](type-aliases/WorkerTokenRequest.md) | - |
| [StartRunRequest](type-aliases/StartRunRequest.md) | - |
| [SignalRunRequest](type-aliases/SignalRunRequest.md) | - |
| [ForkRunRequest](type-aliases/ForkRunRequest.md) | - |
| [DurationInput](type-aliases/DurationInput.md) | - |

## Variables

| Variable | Description |
| ------ | ------ |
| [MAX\_PAYLOAD\_UTF8\_BYTES](variables/MAX_PAYLOAD_UTF8_BYTES.md) | - |
| [defaultPayloadCodec](variables/defaultPayloadCodec.md) | - |
| [QUEUE\_MODES](variables/QUEUE_MODES.md) | - |
| [WORKFLOW\_EVENT\_TYPES](variables/WORKFLOW_EVENT_TYPES.md) | - |
| [TENANT\_ROLES](variables/TENANT_ROLES.md) | - |
| [UUID\_REGEX](variables/UUID_REGEX.md) | - |
| [MAX\_OPEN\_SEQ](variables/MAX_OPEN_SEQ.md) | - |
| [UNKNOWN\_SEQ](variables/UNKNOWN_SEQ.md) | - |
| [CLEAN\_FORK\_BOUNDARY\_EVENTS](variables/CLEAN_FORK_BOUNDARY_EVENTS.md) | - |
| [OPENING\_COMMAND\_EVENTS](variables/OPENING_COMMAND_EVENTS.md) | - |
| [CLOSING\_COMMAND\_EVENTS](variables/CLOSING_COMMAND_EVENTS.md) | - |
| [TraceContextSchema](variables/TraceContextSchema.md) | - |
| [EncodedPayloadSchema](variables/EncodedPayloadSchema.md) | - |
| [SerializedErrorEnvelopeSchema](variables/SerializedErrorEnvelopeSchema.md) | - |
| [QuarantineDiffSchema](variables/QuarantineDiffSchema.md) | - |
| [WorkflowCommandSchema](variables/WorkflowCommandSchema.md) | - |
| [ClaimTasksRequestSchema](variables/ClaimTasksRequestSchema.md) | - |
| [HeartbeatTaskRequestSchema](variables/HeartbeatTaskRequestSchema.md) | - |
| [CompleteActivityRequestSchema](variables/CompleteActivityRequestSchema.md) | - |
| [CompleteTurnRequestSchema](variables/CompleteTurnRequestSchema.md) | - |
| [CompleteTaskRequestSchema](variables/CompleteTaskRequestSchema.md) | - |
| [FailTaskRequestSchema](variables/FailTaskRequestSchema.md) | - |
| [ReleaseTaskRequestSchema](variables/ReleaseTaskRequestSchema.md) | - |
| [WorkerTokenRequestSchema](variables/WorkerTokenRequestSchema.md) | - |
| [StartRunRequestSchema](variables/StartRunRequestSchema.md) | - |
| [SignalRunRequestSchema](variables/SignalRunRequestSchema.md) | - |
| [ForkRunRequestSchema](variables/ForkRunRequestSchema.md) | - |
| [ApprovalChallengeRequestSchema](variables/ApprovalChallengeRequestSchema.md) | - |
| [ApprovalDecideRequestSchema](variables/ApprovalDecideRequestSchema.md) | - |

## Functions

| Function | Description |
| ------ | ------ |
| [jsonUtf8ByteLength](functions/jsonUtf8ByteLength.md) | - |
| [createPayloadCodec](functions/createPayloadCodec.md) | - |
| [isEncodedPayload](functions/isEncodedPayload.md) | - |
| [coerceEncodedPayload](functions/coerceEncodedPayload.md) | - |
| [bytesToHex](functions/bytesToHex.md) | - |
| [bytesToBase64Url](functions/bytesToBase64Url.md) | - |
| [canonicalJsonDigest](functions/canonicalJsonDigest.md) | - |
| [canonicalJsonDigestHex](functions/canonicalJsonDigestHex.md) | - |
| [buildApprovalChallenge](functions/buildApprovalChallenge.md) | - |
| [toSerializedErrorEnvelope](functions/toSerializedErrorEnvelope.md) | - |
| [isUuid](functions/isUuid.md) | - |
| [findOpenCommandsAtPrefix](functions/findOpenCommandsAtPrefix.md) | - |
