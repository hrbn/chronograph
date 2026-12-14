[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [pg-tx](../README.md) / fromPg

# Function: fromPg()

```ts
function fromPg(client): SqlExecutor;
```

Defined in: [sdk/src/pg-tx.ts:21](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L21)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `client` | \{ `query`: (`text`, `values?`) => `Promise`\<\{ `rows`: `unknown`[]; \}\>; \} |
| `client.query` | (`text`, `values?`) => `Promise`\<\{ `rows`: `unknown`[]; \}\> |

## Returns

[`SqlExecutor`](../interfaces/SqlExecutor.md)
