[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [index](../README.md) / WorkflowContext

# Interface: WorkflowContext

Defined in: protocol/dist/workflow.d.ts:55

## Methods

### activity()

```ts
activity<TInput, TOutput>(
   def, 
   input, 
   opts?
): Promise<TOutput>;
```

Defined in: protocol/dist/workflow.d.ts:56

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
| `opts?` | [`ActivityCallOptions`](../../../chronograph-core/interfaces/ActivityCallOptions.md) |

#### Returns

`Promise`\<`TOutput`\>

***

### sleep()

```ts
sleep(key, duration): Promise<void>;
```

Defined in: protocol/dist/workflow.d.ts:57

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

Defined in: protocol/dist/workflow.d.ts:58

##### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-tpayload"></a> `TPayload` |

##### Parameters

| Parameter | Type |
| ------ | ------ |
| `signalName` | `string` |
| `schema` | [`StandardSchemaLike`](../../../chronograph-core/interfaces/StandardSchemaLike.md)\<`TPayload`\> |
| `opts?` | [`WaitForSignalOptions`](../../../chronograph-core/interfaces/WaitForSignalOptions.md) |

##### Returns

`Promise`\<`TPayload`\>

#### Call Signature

```ts
waitForSignal<TPayload>(signalName, opts?): Promise<TPayload>;
```

Defined in: protocol/dist/workflow.d.ts:59

##### Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-tpayload-1"></a> `TPayload` | `unknown` |

##### Parameters

| Parameter | Type |
| ------ | ------ |
| `signalName` | `string` |
| `opts?` | [`WaitForSignalOptions`](../../../chronograph-core/interfaces/WaitForSignalOptions.md) |

##### Returns

`Promise`\<`TPayload`\>

***

### waitForApproval()

```ts
waitForApproval(key, opts): Promise<ApprovalResult>;
```

Defined in: protocol/dist/workflow.d.ts:60

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `key` | `string` |
| `opts` | [`WaitForApprovalOptions`](../../../chronograph-core/interfaces/WaitForApprovalOptions.md) |

#### Returns

`Promise`\<[`ApprovalResult`](ApprovalResult.md)\>

***

### now()

```ts
now(): Promise<Date>;
```

Defined in: protocol/dist/workflow.d.ts:61

#### Returns

`Promise`\<`Date`\>

***

### randomUuid()

```ts
randomUuid(): Promise<string>;
```

Defined in: protocol/dist/workflow.d.ts:62

#### Returns

`Promise`\<`string`\>

***

### patched()

```ts
patched(patchId): Promise<boolean>;
```

Defined in: protocol/dist/workflow.d.ts:63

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

Defined in: protocol/dist/workflow.d.ts:64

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

Defined in: protocol/dist/workflow.d.ts:65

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

Defined in: protocol/dist/workflow.d.ts:68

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
