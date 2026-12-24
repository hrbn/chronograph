[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-worker](../README.md) / HttpWorkerTransport

# Class: HttpWorkerTransport

Defined in: [worker/src/transport.ts:134](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L134)

## Implements

- [`WorkerTransport`](../interfaces/WorkerTransport.md)

## Constructors

### Constructor

```ts
new HttpWorkerTransport(opts): HttpWorkerTransport;
```

Defined in: [worker/src/transport.ts:140](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L140)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | [`HttpWorkerTransportOptions`](../interfaces/HttpWorkerTransportOptions.md) |

#### Returns

`HttpWorkerTransport`

## Methods

### claimTasks()

```ts
claimTasks(req): Promise<ClaimTasksResponse>;
```

Defined in: [worker/src/transport.ts:180](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L180)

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

#### Implementation of

[`WorkerTransport`](../interfaces/WorkerTransport.md).[`claimTasks`](../interfaces/WorkerTransport.md#claimtasks)

***

### getRunEvents()

```ts
getRunEvents(runId, afterSeq?): Promise<RunEventsResponse>;
```

Defined in: [worker/src/transport.ts:188](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L188)

#### Parameters

| Parameter | Type | Default value |
| ------ | ------ | ------ |
| `runId` | `string` | `undefined` |
| `afterSeq?` | `number` | `0` |

#### Returns

`Promise`\<[`RunEventsResponse`](../../chronograph-protocol/index/interfaces/RunEventsResponse.md)\>

#### Implementation of

[`WorkerTransport`](../interfaces/WorkerTransport.md).[`getRunEvents`](../interfaces/WorkerTransport.md#getrunevents)

***

### heartbeatTask()

```ts
heartbeatTask(taskId, req): Promise<{
  status: number;
  body?: HeartbeatTaskResponse;
}>;
```

Defined in: [worker/src/transport.ts:200](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L200)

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

#### Implementation of

[`WorkerTransport`](../interfaces/WorkerTransport.md).[`heartbeatTask`](../interfaces/WorkerTransport.md#heartbeattask)

***

### completeTask()

```ts
completeTask(taskId, req): Promise<{
  status: number;
  body?: unknown;
}>;
```

Defined in: [worker/src/transport.ts:211](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L211)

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

#### Implementation of

[`WorkerTransport`](../interfaces/WorkerTransport.md).[`completeTask`](../interfaces/WorkerTransport.md#completetask)

***

### failTask()

```ts
failTask(taskId, req): Promise<{
  status: number;
}>;
```

Defined in: [worker/src/transport.ts:218](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L218)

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

#### Implementation of

[`WorkerTransport`](../interfaces/WorkerTransport.md).[`failTask`](../interfaces/WorkerTransport.md#failtask)

***

### releaseTask()

```ts
releaseTask(taskId, req): Promise<{
  status: number;
}>;
```

Defined in: [worker/src/transport.ts:223](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L223)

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

#### Implementation of

[`WorkerTransport`](../interfaces/WorkerTransport.md).[`releaseTask`](../interfaces/WorkerTransport.md#releasetask)

***

### close()

```ts
close(): Promise<void>;
```

Defined in: [worker/src/transport.ts:228](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L228)

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`WorkerTransport`](../interfaces/WorkerTransport.md).[`close`](../interfaces/WorkerTransport.md#close)
