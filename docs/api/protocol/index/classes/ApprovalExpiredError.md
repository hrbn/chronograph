[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / ApprovalExpiredError

# Class: ApprovalExpiredError

Defined in: [errors.ts:73](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L73)

## Extends

- [`ChronographError`](ChronographError.md)

## Constructors

### Constructor

```ts
new ApprovalExpiredError(approvalKey, message?): ApprovalExpiredError;
```

Defined in: [errors.ts:76](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L76)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `approvalKey` | `string` |
| `message?` | `string` |

#### Returns

`ApprovalExpiredError`

#### Overrides

[`ChronographError`](ChronographError.md).[`constructor`](ChronographError.md#constructor)

## Properties

| Property | Modifier | Type | Inherited from | Defined in |
| ------ | ------ | ------ | ------ | ------ |
| <a id="property-code"></a> `code` | `readonly` | `string` | [`ChronographError`](ChronographError.md).[`code`](ChronographError.md#property-code) | [errors.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L11) |
| <a id="property-retryable"></a> `retryable` | `readonly` | `boolean` | [`ChronographError`](ChronographError.md).[`retryable`](ChronographError.md#property-retryable) | [errors.ts:12](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L12) |
| <a id="property-details"></a> `details?` | `readonly` | `Record`\<`string`, `unknown`\> | [`ChronographError`](ChronographError.md).[`details`](ChronographError.md#property-details) | [errors.ts:13](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L13) |
| <a id="property-approvalkey"></a> `approvalKey` | `readonly` | `string` | - | [errors.ts:74](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L74) |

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
