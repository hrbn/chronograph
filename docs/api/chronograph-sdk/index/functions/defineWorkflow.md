[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [index](../README.md) / defineWorkflow

# Function: defineWorkflow()

```ts
function defineWorkflow<TInput, TOutput>(opts): WorkflowDefinition<TInput, TOutput>;
```

Defined in: [sdk/src/define.ts:64](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/define.ts#L64)

## Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-tinput"></a> `TInput` |
| <a id="type-parameter-toutput"></a> `TOutput` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | \{ `name`: `string`; `queue?`: `string`; `input`: `StandardSchemaV1`\<`unknown`, `TInput`\>; `output?`: `StandardSchemaV1`\<`unknown`, `TOutput`\>; `run`: (`ctx`, `input`) => `Promise`\<`TOutput`\>; \} |
| `opts.name` | `string` |
| `opts.queue?` | `string` |
| `opts.input` | `StandardSchemaV1`\<`unknown`, `TInput`\> |
| `opts.output?` | `StandardSchemaV1`\<`unknown`, `TOutput`\> |
| `opts.run` | (`ctx`, `input`) => `Promise`\<`TOutput`\> |

## Returns

[`WorkflowDefinition`](../interfaces/WorkflowDefinition.md)\<`TInput`, `TOutput`\>
