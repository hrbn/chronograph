[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [index](../README.md) / ChronographClient

# Class: ChronographClient

Defined in: [sdk/src/client.ts:120](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L120)

## Constructors

### Constructor

```ts
new ChronographClient(opts): ChronographClient;
```

Defined in: [sdk/src/client.ts:127](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L127)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | [`ChronographClientOptions`](../interfaces/ChronographClientOptions.md) |

#### Returns

`ChronographClient`

## Methods

### close()

```ts
close(): void;
```

Defined in: [sdk/src/client.ts:158](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L158)

Stops any background OAuth2 token refresh timer.

#### Returns

`void`

***

### start()

```ts
start<TInput, TOutput>(
   workflow, 
   input, 
   opts?
): Promise<{
  runId: string;
  outcome: string;
}>;
```

Defined in: [sdk/src/client.ts:162](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L162)

#### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-tinput"></a> `TInput` |
| <a id="type-parameter-toutput"></a> `TOutput` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `workflow` | [`WorkflowDefinition`](../interfaces/WorkflowDefinition.md)\<`TInput`, `TOutput`\> |
| `input` | `TInput` |
| `opts?` | \{ `workflowId?`: `string`; `namespace?`: `string`; `queueName?`: `string`; `idempotencyKey?`: `string`; `traceContext?`: \| [`TraceContext`](../../../protocol/index/interfaces/TraceContext.md) \| `null`; \} |
| `opts.workflowId?` | `string` |
| `opts.namespace?` | `string` |
| `opts.queueName?` | `string` |
| `opts.idempotencyKey?` | `string` |
| `opts.traceContext?` | \| [`TraceContext`](../../../protocol/index/interfaces/TraceContext.md) \| `null` |

#### Returns

`Promise`\<\{
  `runId`: `string`;
  `outcome`: `string`;
\}\>

***

### signal()

```ts
signal(
   workflowId, 
   signalName, 
   payload, 
   opts
): Promise<{
  signalId: string;
  duplicated: boolean;
}>;
```

Defined in: [sdk/src/client.ts:192](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L192)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `workflowId` | `string` |
| `signalName` | `string` |
| `payload` | `unknown` |
| `opts` | \{ `idempotencyKey`: `string`; `namespace?`: `string`; \} |
| `opts.idempotencyKey` | `string` |
| `opts.namespace?` | `string` |

#### Returns

`Promise`\<\{
  `signalId`: `string`;
  `duplicated`: `boolean`;
\}\>

***

### getRun()

```ts
getRun(runId): Promise<WorkflowRunSummary>;
```

Defined in: [sdk/src/client.ts:213](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L213)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `runId` | `string` |

#### Returns

`Promise`\<[`WorkflowRunSummary`](../../../protocol/index/interfaces/WorkflowRunSummary.md)\>

***

### cancel()

```ts
cancel(runId, reason): Promise<void>;
```

Defined in: [sdk/src/client.ts:222](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L222)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `runId` | `string` |
| `reason` | `string` |

#### Returns

`Promise`\<`void`\>

***

### unquarantine()

```ts
unquarantine(runId, reason): Promise<void>;
```

Defined in: [sdk/src/client.ts:232](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L232)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `runId` | `string` |
| `reason` | `string` |

#### Returns

`Promise`\<`void`\>
