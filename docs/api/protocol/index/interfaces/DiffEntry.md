[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / DiffEntry

# Interface: DiffEntry

Defined in: [rpc.ts:329](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L329)

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-status"></a> `status` | `"MATCH"` \| `"DIVERGED"` \| `"LEFT_ONLY"` \| `"RIGHT_ONLY"` | [rpc.ts:330](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L330) |
| <a id="property-commandid"></a> `commandId` | `string` \| `null` | [rpc.ts:331](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L331) |
| <a id="property-eventtype"></a> `eventType` | `string` | [rpc.ts:332](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L332) |
| <a id="property-leftevent"></a> `leftEvent` | [`WorkflowEvent`](../type-aliases/WorkflowEvent.md) \| `null` | [rpc.ts:333](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L333) |
| <a id="property-rightevent"></a> `rightEvent` | [`WorkflowEvent`](../type-aliases/WorkflowEvent.md) \| `null` | [rpc.ts:334](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L334) |
