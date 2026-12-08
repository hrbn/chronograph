[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [pg-tx](../README.md) / StartTxOptions

# Interface: StartTxOptions

Defined in: [sdk/src/pg-tx.ts:43](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L43)

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-tx"></a> `tx` | [`SqlExecutor`](SqlExecutor.md) | [sdk/src/pg-tx.ts:44](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L44) |
| <a id="property-tenantid"></a> `tenantId` | `string` | [sdk/src/pg-tx.ts:45](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L45) |
| <a id="property-namespace"></a> `namespace?` | `string` | [sdk/src/pg-tx.ts:46](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L46) |
| <a id="property-workflowid"></a> `workflowId?` | `string` | [sdk/src/pg-tx.ts:47](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L47) |
| <a id="property-queuename"></a> `queueName?` | `string` | [sdk/src/pg-tx.ts:48](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L48) |
| <a id="property-idempotencykey"></a> `idempotencyKey?` | `string` \| `null` | [sdk/src/pg-tx.ts:49](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L49) |
| <a id="property-tracecontext"></a> `traceContext?` | \| [`TraceContext`](../../../protocol/index/interfaces/TraceContext.md) \| `null` | [sdk/src/pg-tx.ts:50](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L50) |
| <a id="property-codec"></a> `codec?` | [`PayloadCodec`](../../../protocol/index/interfaces/PayloadCodec.md) | [sdk/src/pg-tx.ts:51](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/pg-tx.ts#L51) |
