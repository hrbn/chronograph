[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / UnmockedShadowActivityError

# Class: UnmockedShadowActivityError

Defined in: [errors.ts:99](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L99)

## Extends

- [`ChronographError`](ChronographError.md)

## Constructors

### Constructor

```ts
new UnmockedShadowActivityError(activityName): UnmockedShadowActivityError;
```

Defined in: [errors.ts:102](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L102)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `activityName` | `string` |

#### Returns

`UnmockedShadowActivityError`

#### Overrides

[`ChronographError`](ChronographError.md).[`constructor`](ChronographError.md#constructor)

## Properties

| Property | Modifier | Type | Inherited from | Defined in |
| ------ | ------ | ------ | ------ | ------ |
| <a id="property-code"></a> `code` | `readonly` | `string` | [`ChronographError`](ChronographError.md).[`code`](ChronographError.md#property-code) | [errors.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L11) |
| <a id="property-retryable"></a> `retryable` | `readonly` | `boolean` | [`ChronographError`](ChronographError.md).[`retryable`](ChronographError.md#property-retryable) | [errors.ts:12](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L12) |
| <a id="property-details"></a> `details?` | `readonly` | `Record`\<`string`, `unknown`\> | [`ChronographError`](ChronographError.md).[`details`](ChronographError.md#property-details) | [errors.ts:13](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L13) |
| <a id="property-activityname"></a> `activityName` | `readonly` | `string` | - | [errors.ts:100](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L100) |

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
