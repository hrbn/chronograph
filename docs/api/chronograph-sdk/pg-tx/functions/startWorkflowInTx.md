[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [pg-tx](../README.md) / startWorkflowInTx

# Function: startWorkflowInTx()

```ts
function startWorkflowInTx<TInput, TOutput>(
   workflow, 
   input, 
   opts
): Promise<{
  runId: string | null;
  outcome: StartRunOutcome;
}>;
```

Defined in: [sdk/src/pg-tx.ts:67](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L67)

Initiates a workflow inside the caller's existing PostgreSQL transaction via
SECURITY DEFINER function `chronograph.start_run_v1` (zero dual-writes).

## Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-tinput"></a> `TInput` |
| <a id="type-parameter-toutput"></a> `TOutput` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `workflow` | [`WorkflowDefinition`](../../index/interfaces/WorkflowDefinition.md)\<`TInput`, `TOutput`\> |
| `input` | `TInput` |
| `opts` | [`StartTxOptions`](../interfaces/StartTxOptions.md) |

## Returns

`Promise`\<\{
  `runId`: `string` \| `null`;
  `outcome`: [`StartRunOutcome`](../../../chronograph-protocol/index/type-aliases/StartRunOutcome.md);
\}\>
