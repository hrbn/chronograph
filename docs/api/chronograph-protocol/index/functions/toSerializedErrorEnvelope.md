[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / toSerializedErrorEnvelope

# Function: toSerializedErrorEnvelope()

```ts
function toSerializedErrorEnvelope(
   err, 
   defaultCode?, 
   defaultRetryable?
): object;
```

Defined in: [errors.ts:187](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/errors.ts#L187)

## Parameters

| Parameter | Type | Default value |
| ------ | ------ | ------ |
| `err` | `unknown` | `undefined` |
| `defaultCode?` | `string` | `"WORKFLOW_ERROR"` |
| `defaultRetryable?` | `boolean` | `false` |

## Returns

`object`

### envelope

```ts
envelope: SerializedErrorEnvelope;
```

### retryable

```ts
retryable: boolean;
```
