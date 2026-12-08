[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / toSerializedErrorEnvelope

# Function: toSerializedErrorEnvelope()

```ts
function toSerializedErrorEnvelope(
   err, 
   defaultCode?, 
   defaultRetryable?
): object;
```

Defined in: [errors.ts:177](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/errors.ts#L177)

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
