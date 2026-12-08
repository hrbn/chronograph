[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [index](../README.md) / ChronographClient

# Class: ChronographClient

Defined in: [sdk/src/client.ts:15](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L15)

## Constructors

### Constructor

```ts
new ChronographClient(opts): ChronographClient;
```

Defined in: [sdk/src/client.ts:20](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L20)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | [`ChronographClientOptions`](../interfaces/ChronographClientOptions.md) |

#### Returns

`ChronographClient`

## Methods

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

Defined in: [sdk/src/client.ts:26](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L26)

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

Defined in: [sdk/src/client.ts:55](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L55)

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

Defined in: [sdk/src/client.ts:75](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L75)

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

Defined in: [sdk/src/client.ts:83](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L83)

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

Defined in: [sdk/src/client.ts:92](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L92)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `runId` | `string` |
| `reason` | `string` |

#### Returns

`Promise`\<`void`\>
