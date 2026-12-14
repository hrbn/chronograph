[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [index](../README.md) / defineActivity

# Function: defineActivity()

```ts
function defineActivity<TInput, TOutput>(opts): ActivityDefinition<TInput, TOutput>;
```

Defined in: [sdk/src/define.ts:42](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/define.ts#L42)

## Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-tinput"></a> `TInput` |
| <a id="type-parameter-toutput"></a> `TOutput` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | \{ `name`: `string`; `queue?`: `string`; `allowInShadow?`: `boolean`; `retry?`: \{ `maxAttempts?`: `number`; \}; `timeoutMs?`: `number`; `input`: `StandardSchemaV1`\<`unknown`, `TInput`\>; `output?`: `StandardSchemaV1`\<`unknown`, `TOutput`\>; `run`: (`ctx`, `input`) => `Promise`\<`TOutput`\>; \} |
| `opts.name` | `string` |
| `opts.queue?` | `string` |
| `opts.allowInShadow?` | `boolean` |
| `opts.retry?` | \{ `maxAttempts?`: `number`; \} |
| `opts.retry.maxAttempts?` | `number` |
| `opts.timeoutMs?` | `number` |
| `opts.input` | `StandardSchemaV1`\<`unknown`, `TInput`\> |
| `opts.output?` | `StandardSchemaV1`\<`unknown`, `TOutput`\> |
| `opts.run` | (`ctx`, `input`) => `Promise`\<`TOutput`\> |

## Returns

[`ActivityDefinition`](../interfaces/ActivityDefinition.md)\<`TInput`, `TOutput`\>
