[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / NonRetryableError

# Class: NonRetryableError

Defined in: [errors.ts:41](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L41)

## Extends

- [`ChronographError`](ChronographError.md)

## Constructors

### Constructor

```ts
new NonRetryableError(message, details?): NonRetryableError;
```

Defined in: [errors.ts:42](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L42)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `string` |
| `details?` | `Record`\<`string`, `unknown`\> |

#### Returns

`NonRetryableError`

#### Overrides

[`ChronographError`](ChronographError.md).[`constructor`](ChronographError.md#constructor)

## Properties

| Property | Modifier | Type | Inherited from | Defined in |
| ------ | ------ | ------ | ------ | ------ |
| <a id="property-code"></a> `code` | `readonly` | `string` | [`ChronographError`](ChronographError.md).[`code`](ChronographError.md#property-code) | [errors.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L11) |
| <a id="property-retryable"></a> `retryable` | `readonly` | `boolean` | [`ChronographError`](ChronographError.md).[`retryable`](ChronographError.md#property-retryable) | [errors.ts:12](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L12) |
| <a id="property-details"></a> `details?` | `readonly` | `Record`\<`string`, `unknown`\> | [`ChronographError`](ChronographError.md).[`details`](ChronographError.md#property-details) | [errors.ts:13](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L13) |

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
