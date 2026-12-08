[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / PayloadTooLargeError

# Class: PayloadTooLargeError

Defined in: [errors.ts:152](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L152)

## Extends

- [`ChronographError`](ChronographError.md)

## Constructors

### Constructor

```ts
new PayloadTooLargeError(byteLength, maxBytes): PayloadTooLargeError;
```

Defined in: [errors.ts:156](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L156)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `byteLength` | `number` |
| `maxBytes` | `number` |

#### Returns

`PayloadTooLargeError`

#### Overrides

[`ChronographError`](ChronographError.md).[`constructor`](ChronographError.md#constructor)

## Properties

| Property | Modifier | Type | Inherited from | Defined in |
| ------ | ------ | ------ | ------ | ------ |
| <a id="property-code"></a> `code` | `readonly` | `string` | [`ChronographError`](ChronographError.md).[`code`](ChronographError.md#property-code) | [errors.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L11) |
| <a id="property-retryable"></a> `retryable` | `readonly` | `boolean` | [`ChronographError`](ChronographError.md).[`retryable`](ChronographError.md#property-retryable) | [errors.ts:12](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L12) |
| <a id="property-details"></a> `details?` | `readonly` | `Record`\<`string`, `unknown`\> | [`ChronographError`](ChronographError.md).[`details`](ChronographError.md#property-details) | [errors.ts:13](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L13) |
| <a id="property-bytelength"></a> `byteLength` | `readonly` | `number` | - | [errors.ts:153](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L153) |
| <a id="property-maxbytes"></a> `maxBytes` | `readonly` | `number` | - | [errors.ts:154](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L154) |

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
