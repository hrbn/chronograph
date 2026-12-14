[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [pg-tx](../README.md) / signalWorkflowInTx

# Function: signalWorkflowInTx()

```ts
function signalWorkflowInTx(
   workflowId, 
   signalName, 
   payload, 
   opts
): Promise<{
  signalId: string;
  duplicated: boolean;
}>;
```

Defined in: [sdk/src/pg-tx.ts:100](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L100)

Sends a workflow signal inside the caller's existing PostgreSQL transaction via
SECURITY DEFINER function `chronograph.signal_run_v1` (lock-free pending_signals inbox).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `workflowId` | `string` |
| `signalName` | `string` |
| `payload` | `unknown` |
| `opts` | [`SignalTxOptions`](../interfaces/SignalTxOptions.md) |

## Returns

`Promise`\<\{
  `signalId`: `string`;
  `duplicated`: `boolean`;
\}\>
