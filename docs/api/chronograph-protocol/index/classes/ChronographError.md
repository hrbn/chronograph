[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / ChronographError

# Class: ChronographError

Defined in: [errors.ts:10](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/errors.ts#L10)

## Extends

- `Error`

## Extended by

- [`NonRetryableError`](NonRetryableError.md)
- [`ActivityFailureError`](ActivityFailureError.md)
- [`ApprovalExpiredError`](ApprovalExpiredError.md)
- [`SignalTimeoutError`](SignalTimeoutError.md)
- [`UnmockedShadowActivityError`](UnmockedShadowActivityError.md)
- [`NonDeterminismError`](NonDeterminismError.md)
- [`ActivityTimeoutError`](ActivityTimeoutError.md)
- [`PayloadTooLargeError`](PayloadTooLargeError.md)
- [`ForkValidationError`](ForkValidationError.md)
- [`AdminValidationError`](AdminValidationError.md)

## Constructors

### Constructor

```ts
new ChronographError(message, opts): ChronographError;
```

Defined in: [errors.ts:15](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/errors.ts#L15)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `string` |
| `opts` | \{ `code`: `string`; `retryable`: `boolean`; `details?`: `Record`\<`string`, `unknown`\>; \} |
| `opts.code` | `string` |
| `opts.retryable` | `boolean` |
| `opts.details?` | `Record`\<`string`, `unknown`\> |

#### Returns

`ChronographError`

#### Overrides

`Error.constructor`

## Properties

| Property | Modifier | Type | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-code"></a> `code` | `readonly` | `string` | [errors.ts:11](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/errors.ts#L11) |
| <a id="property-retryable"></a> `retryable` | `readonly` | `boolean` | [errors.ts:12](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/errors.ts#L12) |
| <a id="property-details"></a> `details?` | `readonly` | `Record`\<`string`, `unknown`\> | [errors.ts:13](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/errors.ts#L13) |

## Methods

### toEnvelope()

```ts
toEnvelope(): SerializedErrorEnvelope;
```

Defined in: [errors.ts:28](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/errors.ts#L28)

#### Returns

[`SerializedErrorEnvelope`](../interfaces/SerializedErrorEnvelope.md)
