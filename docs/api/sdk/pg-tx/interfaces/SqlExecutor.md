[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [pg-tx](../README.md) / SqlExecutor

# Interface: SqlExecutor

Defined in: [sdk/src/pg-tx.ts:14](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L14)

Minimal driver-agnostic SQL transaction executor interface.
Compatible with node-postgres (`pg.PoolClient`), Kysely transactions, Drizzle, etc.

## Methods

### query()

```ts
query<T>(sql, params?): Promise<{
  rows: T[];
}>;
```

Defined in: [sdk/src/pg-tx.ts:15](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L15)

#### Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-t"></a> `T` *extends* `Record`\<`string`, `unknown`\> | `Record`\<`string`, `unknown`\> |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `string` |
| `params?` | `unknown`[] |

#### Returns

`Promise`\<\{
  `rows`: `T`[];
\}\>
