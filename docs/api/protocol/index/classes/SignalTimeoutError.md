[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / SignalTimeoutError

# Class: SignalTimeoutError

Defined in: [errors.ts:86](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L86)

## Extends

- [`ChronographError`](ChronographError.md)

## Constructors

### Constructor

```ts
new SignalTimeoutError(signalName, message?): SignalTimeoutError;
```

Defined in: [errors.ts:89](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L89)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `signalName` | `string` |
| `message?` | `string` |

#### Returns

`SignalTimeoutError`

#### Overrides

[`ChronographError`](ChronographError.md).[`constructor`](ChronographError.md#constructor)

## Properties

| Property | Modifier | Type | Inherited from | Defined in |
| ------ | ------ | ------ | ------ | ------ |
| <a id="property-code"></a> `code` | `readonly` | `string` | [`ChronographError`](ChronographError.md).[`code`](ChronographError.md#property-code) | [errors.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L11) |
| <a id="property-retryable"></a> `retryable` | `readonly` | `boolean` | [`ChronographError`](ChronographError.md).[`retryable`](ChronographError.md#property-retryable) | [errors.ts:12](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L12) |
| <a id="property-details"></a> `details?` | `readonly` | `Record`\<`string`, `unknown`\> | [`ChronographError`](ChronographError.md).[`details`](ChronographError.md#property-details) | [errors.ts:13](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L13) |
| <a id="property-signalname"></a> `signalName` | `readonly` | `string` | - | [errors.ts:87](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L87) |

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
