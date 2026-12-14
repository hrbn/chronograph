[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-worker](../README.md) / normalizeActivityError

# Function: normalizeActivityError()

```ts
function normalizeActivityError(err): object;
```

Defined in: [worker/src/activity-runner.ts:40](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/activity-runner.ts#L40)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `err` | `unknown` |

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
