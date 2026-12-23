[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / ActivityTimeoutError

# Class: ActivityTimeoutError

Defined in: [errors.ts:137](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L137)

## Extends

- [`ChronographError`](ChronographError.md)

## Constructors

### Constructor

```ts
new ActivityTimeoutError(activityName, timeoutMs): ActivityTimeoutError;
```

Defined in: [errors.ts:141](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L141)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `activityName` | `string` |
| `timeoutMs` | `number` |

#### Returns

`ActivityTimeoutError`

#### Overrides

[`ChronographError`](ChronographError.md).[`constructor`](ChronographError.md#constructor)

## Properties

| Property | Modifier | Type | Inherited from | Defined in |
| ------ | ------ | ------ | ------ | ------ |
| <a id="property-code"></a> `code` | `readonly` | `string` | [`ChronographError`](ChronographError.md).[`code`](ChronographError.md#property-code) | [errors.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L11) |
| <a id="property-retryable"></a> `retryable` | `readonly` | `boolean` | [`ChronographError`](ChronographError.md).[`retryable`](ChronographError.md#property-retryable) | [errors.ts:12](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L12) |
| <a id="property-details"></a> `details?` | `readonly` | `Record`\<`string`, `unknown`\> | [`ChronographError`](ChronographError.md).[`details`](ChronographError.md#property-details) | [errors.ts:13](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L13) |
| <a id="property-activityname"></a> `activityName` | `readonly` | `string` | - | [errors.ts:138](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L138) |
| <a id="property-timeoutms"></a> `timeoutMs` | `readonly` | `number` | - | [errors.ts:139](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L139) |

## Methods

### toEnvelope()

```ts
toEnvelope(): SerializedErrorEnvelope;
```

Defined in: [errors.ts:28](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L28)

#### Returns

[`SerializedErrorEnvelope`](../interfaces/SerializedErrorEnvelope.md)

#### Inherited from

[`ChronographError`](ChronographError.md).[`toEnvelope`](ChronographError.md#toenvelope)
