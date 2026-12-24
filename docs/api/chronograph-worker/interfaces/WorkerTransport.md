[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-worker](../README.md) / WorkerTransport

# Interface: WorkerTransport

Defined in: [worker/src/transport.ts:15](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L15)

## Methods

### claimTasks()

```ts
claimTasks(req): Promise<ClaimTasksResponse>;
```

Defined in: [worker/src/transport.ts:16](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L16)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `req` | \{ `queueName`: `string`; `taskType`: `"WORKFLOW_TURN"` \| `"ACTIVITY"`; `limit`: `number`; `leaseDurationMs`: `number`; `waitMs`: `number`; `workerId`: `string`; \} |
| `req.queueName` | `string` |
| `req.taskType` | `"WORKFLOW_TURN"` \| `"ACTIVITY"` |
| `req.limit` | `number` |
| `req.leaseDurationMs` | `number` |
| `req.waitMs` | `number` |
| `req.workerId` | `string` |

#### Returns

`Promise`\<[`ClaimTasksResponse`](../../chronograph-protocol/index/interfaces/ClaimTasksResponse.md)\>

***

### getRunEvents()

```ts
getRunEvents(runId, afterSeq?): Promise<RunEventsResponse>;
```

Defined in: [worker/src/transport.ts:17](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L17)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `runId` | `string` |
| `afterSeq?` | `number` |

#### Returns

`Promise`\<[`RunEventsResponse`](../../chronograph-protocol/index/interfaces/RunEventsResponse.md)\>

***

### heartbeatTask()

```ts
heartbeatTask(taskId, req): Promise<{
  status: number;
  body?: HeartbeatTaskResponse;
}>;
```

Defined in: [worker/src/transport.ts:18](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L18)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `taskId` | `string` |
| `req` | \{ `fenceToken`: `string`; `leaseDurationMs`: `number`; `progress?`: `unknown`; \} |
| `req.fenceToken` | `string` |
| `req.leaseDurationMs` | `number` |
| `req.progress?` | `unknown` |

#### Returns

`Promise`\<\{
  `status`: `number`;
  `body?`: [`HeartbeatTaskResponse`](../../chronograph-protocol/index/interfaces/HeartbeatTaskResponse.md);
\}\>

***

### completeTask()

```ts
completeTask(taskId, req): Promise<{
  status: number;
  body?: unknown;
}>;
```

Defined in: [worker/src/transport.ts:19](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L19)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `taskId` | `string` |
| `req` | \| \{ `taskType`: `"ACTIVITY"`; `fenceToken`: `string`; `workerBuildId`: `string`; `output`: \{ `v`: `1`; `encoding`: `"superjson"`; `data`: `unknown`; `meta?`: `Record`\<`string`, `unknown`\>; \}; `traceContext?`: \| \{ `traceparent`: `string`; `tracestate?`: `string`; \} \| `null`; \} \| \{ `taskType`: `"WORKFLOW_TURN"`; `fenceToken`: `string`; `expectedLastSeq`: `number`; `workerBuildId`: `string`; `outcome`: `"SUSPEND"` \| `"COMPLETE"` \| `"CONTINUE_AS_NEW"` \| `"FAIL"` \| `"QUARANTINE"`; `commands`: ( \| \{ `type`: `"SCHEDULE_ACTIVITY"`; `commandId`: `string`; `activityName`: `string`; `queueName?`: `string`; `input`: \{ `v`: `1`; `encoding`: `"superjson"`; `data`: `unknown`; `meta?`: `Record`\<`string`, `unknown`\>; \}; `maxAttempts`: `number`; `timeoutMs?`: `number`; \} \| \{ `type`: `"START_TIMER"`; `commandId`: `string`; `timerKey`: `string`; `kind`: `"SIGNAL_TIMEOUT"` \| `"SLEEP"` \| `"APPROVAL_TIMEOUT"`; `fireAt`: `string`; \} \| \{ `type`: `"CANCEL_TIMER"`; `commandId`: `string`; `scheduledSeq`: `number`; `timerKey`: `string`; `reason`: `string`; \} \| \{ `type`: `"CANCEL_ACTIVITY"`; `commandId`: `string`; `scheduledSeq`: `number`; `activityName`: `string`; `reason`: `string`; \} \| \{ `type`: `"REQUEST_APPROVAL"`; `commandId`: `string`; `approvalKey`: `string`; `requiredRole`: `string`; `requirePasskey`: `boolean`; `payload`: `unknown`; `expiresAt`: `string` \| `null`; \} \| \{ `type`: `"RECORD_CLOCK"`; `commandId`: `string`; `isoTimestamp`: `string`; `epochMs`: `number`; \} \| \{ `type`: `"RECORD_UUID"`; `commandId`: `string`; `uuid`: `string`; \} \| \{ `type`: `"RECORD_PATCH"`; `commandId`: `string`; `patchId`: `string`; `branchPath`: `string`; \} \| \{ `type`: `"RESOLVE_RACE"`; `commandId`: `string`; `raceId`: `string`; `winnerBranchKey`: `string`; \})[]; `output?`: \{ `v`: `1`; `encoding`: `"superjson"`; `data`: `unknown`; `meta?`: `Record`\<`string`, `unknown`\>; \}; `nextInput?`: \{ `v`: `1`; `encoding`: `"superjson"`; `data`: `unknown`; `meta?`: `Record`\<`string`, `unknown`\>; \}; `error?`: \{ `name`: `string`; `message`: `string`; `code`: `string`; `retryable`: `boolean`; `stack?`: `string`; `details?`: `Record`\<`string`, `unknown`\>; \}; `quarantineDiff?`: \{ `seq`: `number`; `commandId`: `string`; `expected`: `string`; `actual`: `string`; `originalBuildId`: `string` \| `null`; `replayBuildId`: `string` \| `null`; \}; `hasRaceResolution`: `boolean`; `traceContext?`: \| \{ `traceparent`: `string`; `tracestate?`: `string`; \} \| `null`; \} |

#### Returns

`Promise`\<\{
  `status`: `number`;
  `body?`: `unknown`;
\}\>

***

### failTask()

```ts
failTask(taskId, req): Promise<{
  status: number;
}>;
```

Defined in: [worker/src/transport.ts:20](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L20)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `taskId` | `string` |
| `req` | \{ `fenceToken`: `string`; `workerBuildId`: `string`; `error`: \{ `name`: `string`; `message`: `string`; `code`: `string`; `retryable`: `boolean`; `stack?`: `string`; `details?`: `Record`\<`string`, `unknown`\>; \}; `retryable`: `boolean`; \} |
| `req.fenceToken` | `string` |
| `req.workerBuildId` | `string` |
| `req.error` | \{ `name`: `string`; `message`: `string`; `code`: `string`; `retryable`: `boolean`; `stack?`: `string`; `details?`: `Record`\<`string`, `unknown`\>; \} |
| `req.error.name` | `string` |
| `req.error.message` | `string` |
| `req.error.code` | `string` |
| `req.error.retryable` | `boolean` |
| `req.error.stack?` | `string` |
| `req.error.details?` | `Record`\<`string`, `unknown`\> |
| `req.retryable` | `boolean` |

#### Returns

`Promise`\<\{
  `status`: `number`;
\}\>

***

### releaseTask()

```ts
releaseTask(taskId, req): Promise<{
  status: number;
}>;
```

Defined in: [worker/src/transport.ts:21](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L21)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `taskId` | `string` |
| `req` | \{ `fenceToken`: `string`; \} |
| `req.fenceToken` | `string` |

#### Returns

`Promise`\<\{
  `status`: `number`;
\}\>

***

### close()

```ts
close(): Promise<void>;
```

Defined in: [worker/src/transport.ts:22](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L22)

#### Returns

`Promise`\<`void`\>
