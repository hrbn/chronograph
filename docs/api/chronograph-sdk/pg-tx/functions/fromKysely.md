[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [pg-tx](../README.md) / fromKysely

# Function: fromKysely()

```ts
function fromKysely(trx): SqlExecutor;
```

Defined in: [sdk/src/pg-tx.ts:32](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L32)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `trx` | \{ `executeQuery`: \<`R`\>(`compiledQuery`) => `Promise`\<\{ `rows`: `R`[]; \}\>; \} |
| `trx.executeQuery` | \<`R`\>(`compiledQuery`) => `Promise`\<\{ `rows`: `R`[]; \}\> |

## Returns

[`SqlExecutor`](../interfaces/SqlExecutor.md)
