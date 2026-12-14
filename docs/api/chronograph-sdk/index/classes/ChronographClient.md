[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [index](../README.md) / ChronographClient

# Class: ChronographClient

Defined in: [sdk/src/client.ts:159](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/client.ts#L159)

## Constructors

### Constructor

```ts
new ChronographClient(opts): ChronographClient;
```

Defined in: [sdk/src/client.ts:166](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/client.ts#L166)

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

Defined in: [sdk/src/client.ts:196](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/client.ts#L196)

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

Defined in: [sdk/src/client.ts:200](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/client.ts#L200)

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
| `opts?` | \{ `workflowId?`: `string`; `namespace?`: `string`; `queueName?`: `string`; `idempotencyKey?`: `string`; `traceContext?`: \| [`TraceContext`](../../../chronograph-protocol/index/interfaces/TraceContext.md) \| `null`; \} |
| `opts.workflowId?` | `string` |
| `opts.namespace?` | `string` |
| `opts.queueName?` | `string` |
| `opts.idempotencyKey?` | `string` |
| `opts.traceContext?` | \| [`TraceContext`](../../../chronograph-protocol/index/interfaces/TraceContext.md) \| `null` |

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

Defined in: [sdk/src/client.ts:230](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/client.ts#L230)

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

Defined in: [sdk/src/client.ts:251](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/client.ts#L251)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `runId` | `string` |

#### Returns

`Promise`\<[`WorkflowRunSummary`](../../../chronograph-protocol/index/interfaces/WorkflowRunSummary.md)\>

***

### cancel()

```ts
cancel(runId, reason): Promise<void>;
```

Defined in: [sdk/src/client.ts:260](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/client.ts#L260)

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

Defined in: [sdk/src/client.ts:270](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/client.ts#L270)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `runId` | `string` |
| `reason` | `string` |

#### Returns

`Promise`\<`void`\>
