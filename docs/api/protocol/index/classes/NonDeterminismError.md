[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / NonDeterminismError

# Class: NonDeterminismError

Defined in: [errors.ts:115](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L115)

## Extends

- [`ChronographError`](ChronographError.md)

## Constructors

### Constructor

```ts
new NonDeterminismError(opts): NonDeterminismError;
```

Defined in: [errors.ts:121](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L121)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | \{ `seq`: `number`; `commandId`: `string`; `expected`: `string`; `actual`: `string`; \} |
| `opts.seq` | `number` |
| `opts.commandId` | `string` |
| `opts.expected` | `string` |
| `opts.actual` | `string` |

#### Returns

`NonDeterminismError`

#### Overrides

[`ChronographError`](ChronographError.md).[`constructor`](ChronographError.md#constructor)

## Properties

| Property | Modifier | Type | Inherited from | Defined in |
| ------ | ------ | ------ | ------ | ------ |
| <a id="property-code"></a> `code` | `readonly` | `string` | [`ChronographError`](ChronographError.md).[`code`](ChronographError.md#property-code) | [errors.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L11) |
| <a id="property-retryable"></a> `retryable` | `readonly` | `boolean` | [`ChronographError`](ChronographError.md).[`retryable`](ChronographError.md#property-retryable) | [errors.ts:12](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L12) |
| <a id="property-details"></a> `details?` | `readonly` | `Record`\<`string`, `unknown`\> | [`ChronographError`](ChronographError.md).[`details`](ChronographError.md#property-details) | [errors.ts:13](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L13) |
| <a id="property-seq"></a> `seq` | `readonly` | `number` | - | [errors.ts:116](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L116) |
| <a id="property-commandid"></a> `commandId` | `readonly` | `string` | - | [errors.ts:117](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L117) |
| <a id="property-expected"></a> `expected` | `readonly` | `string` | - | [errors.ts:118](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L118) |
| <a id="property-actual"></a> `actual` | `readonly` | `string` | - | [errors.ts:119](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L119) |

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
