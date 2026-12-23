[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / WorkflowContext

# Interface: WorkflowContext

Defined in: [workflow.ts:53](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L53)

## Methods

### activity()

```ts
activity<TInput, TOutput>(
   def, 
   input, 
   opts?
): Promise<TOutput>;
```

Defined in: [workflow.ts:54](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L54)

#### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-tinput"></a> `TInput` |
| <a id="type-parameter-toutput"></a> `TOutput` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `def` | [`ActivityDescriptor`](ActivityDescriptor.md)\<`TInput`, `TOutput`\> |
| `input` | `TInput` |
| `opts?` | [`ActivityCallOptions`](ActivityCallOptions.md) |

#### Returns

`Promise`\<`TOutput`\>

***

### sleep()

```ts
sleep(key, duration): Promise<void>;
```

Defined in: [workflow.ts:60](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L60)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `key` | `string` |
| `duration` | [`DurationInput`](../type-aliases/DurationInput.md) |

#### Returns

`Promise`\<`void`\>

***

### waitForSignal()

#### Call Signature

```ts
waitForSignal<TPayload>(
   signalName, 
   schema, 
   opts?
): Promise<TPayload>;
```

Defined in: [workflow.ts:62](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L62)

##### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-tpayload"></a> `TPayload` |

##### Parameters

| Parameter | Type |
| ------ | ------ |
| `signalName` | `string` |
| `schema` | [`StandardSchemaLike`](StandardSchemaLike.md)\<`TPayload`\> |
| `opts?` | [`WaitForSignalOptions`](WaitForSignalOptions.md) |

##### Returns

`Promise`\<`TPayload`\>

#### Call Signature

```ts
waitForSignal<TPayload>(signalName, opts?): Promise<TPayload>;
```

Defined in: [workflow.ts:67](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L67)

##### Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-tpayload-1"></a> `TPayload` | `unknown` |

##### Parameters

| Parameter | Type |
| ------ | ------ |
| `signalName` | `string` |
| `opts?` | [`WaitForSignalOptions`](WaitForSignalOptions.md) |

##### Returns

`Promise`\<`TPayload`\>

***

### waitForApproval()

```ts
waitForApproval(key, opts): Promise<ApprovalResult>;
```

Defined in: [workflow.ts:72](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L72)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `key` | `string` |
| `opts` | [`WaitForApprovalOptions`](WaitForApprovalOptions.md) |

#### Returns

`Promise`\<[`ApprovalResult`](ApprovalResult.md)\>

***

### now()

```ts
now(): Promise<Date>;
```

Defined in: [workflow.ts:74](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L74)

#### Returns

`Promise`\<`Date`\>

***

### randomUuid()

```ts
randomUuid(): Promise<string>;
```

Defined in: [workflow.ts:76](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L76)

#### Returns

`Promise`\<`string`\>

***

### patched()

```ts
patched(patchId): Promise<boolean>;
```

Defined in: [workflow.ts:78](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L78)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `patchId` | `string` |

#### Returns

`Promise`\<`boolean`\>

***

### continueAsNew()

```ts
continueAsNew(nextInput): Promise<never>;
```

Defined in: [workflow.ts:80](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L80)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `nextInput` | `unknown` |

#### Returns

`Promise`\<`never`\>

***

### all()

```ts
all<T>(branches): Promise<{ [K in string | number | symbol]: Awaited<ReturnType<T[K]>> }>;
```

Defined in: [workflow.ts:82](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L82)

#### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-t"></a> `T` *extends* `Record`\<`string`, (`ctx`) => `Promise`\<`unknown`\>\> |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `branches` | `T` |

#### Returns

`Promise`\<\{ \[K in string \| number \| symbol\]: Awaited\<ReturnType\<T\[K\]\>\> \}\>

***

### race()

```ts
race<T>(branches): Promise<{ [K in string | number | symbol]: { winner: K; value: Awaited<ReturnType<T[K]>> } }[keyof T]>;
```

Defined in: [workflow.ts:86](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L86)

#### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-t-1"></a> `T` *extends* `Record`\<`string`, (`ctx`) => `Promise`\<`unknown`\>\> |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `branches` | `T` |

#### Returns

`Promise`\<\{ \[K in string \| number \| symbol\]: \{ winner: K; value: Awaited\<ReturnType\<T\[K\]\>\> \} \}\[keyof `T`\]\>
