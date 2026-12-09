[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / ActivityFailureError

# Class: ActivityFailureError

Defined in: [errors.ts:51](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L51)

## Extends

- [`ChronographError`](ChronographError.md)

## Constructors

### Constructor

```ts
new ActivityFailureError(message, opts): ActivityFailureError;
```

Defined in: [errors.ts:55](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L55)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `string` |
| `opts` | \{ `activityName`: `string`; `attempt`: `number`; `retryable?`: `boolean`; `details?`: `Record`\<`string`, `unknown`\>; \} |
| `opts.activityName` | `string` |
| `opts.attempt` | `number` |
| `opts.retryable?` | `boolean` |
| `opts.details?` | `Record`\<`string`, `unknown`\> |

#### Returns

`ActivityFailureError`

#### Overrides

[`ChronographError`](ChronographError.md).[`constructor`](ChronographError.md#constructor)

## Properties

| Property | Modifier | Type | Inherited from | Defined in |
| ------ | ------ | ------ | ------ | ------ |
| <a id="property-code"></a> `code` | `readonly` | `string` | [`ChronographError`](ChronographError.md).[`code`](ChronographError.md#property-code) | [errors.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L11) |
| <a id="property-retryable"></a> `retryable` | `readonly` | `boolean` | [`ChronographError`](ChronographError.md).[`retryable`](ChronographError.md#property-retryable) | [errors.ts:12](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L12) |
| <a id="property-details"></a> `details?` | `readonly` | `Record`\<`string`, `unknown`\> | [`ChronographError`](ChronographError.md).[`details`](ChronographError.md#property-details) | [errors.ts:13](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L13) |
| <a id="property-activityname"></a> `activityName` | `readonly` | `string` | - | [errors.ts:52](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L52) |
| <a id="property-attempt"></a> `attempt` | `readonly` | `number` | - | [errors.ts:53](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L53) |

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
