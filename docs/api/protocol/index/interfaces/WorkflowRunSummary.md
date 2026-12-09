[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / WorkflowRunSummary

# Interface: WorkflowRunSummary

Defined in: [rpc.ts:306](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L306)

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-id"></a> `id` | `string` | [rpc.ts:307](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L307) |
| <a id="property-workflowid"></a> `workflowId` | `string` | [rpc.ts:308](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L308) |
| <a id="property-tenantid"></a> `tenantId` | `string` | [rpc.ts:309](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L309) |
| <a id="property-namespace"></a> `namespace` | `string` | [rpc.ts:310](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L310) |
| <a id="property-workflowname"></a> `workflowName` | `string` | [rpc.ts:311](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L311) |
| <a id="property-queuename"></a> `queueName` | `string` | [rpc.ts:312](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L312) |
| <a id="property-status"></a> `status` | [`WorkflowRunStatus`](../type-aliases/WorkflowRunStatus.md) | [rpc.ts:313](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L313) |
| <a id="property-parentrunid"></a> `parentRunId` | `string` \| `null` | [rpc.ts:314](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L314) |
| <a id="property-forkedfromseq"></a> `forkedFromSeq` | `number` \| `null` | [rpc.ts:315](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L315) |
| <a id="property-isshadow"></a> `isShadow` | `boolean` | [rpc.ts:316](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L316) |
| <a id="property-lastseq"></a> `lastSeq` | `number` | [rpc.ts:317](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L317) |
| <a id="property-quarantinediff"></a> `quarantineDiff` | [`QuarantineDiff`](QuarantineDiff.md) \| `null` | [rpc.ts:318](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L318) |
| <a id="property-createdat"></a> `createdAt` | `string` | [rpc.ts:319](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L319) |
| <a id="property-updatedat"></a> `updatedAt` | `string` | [rpc.ts:320](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L320) |
| <a id="property-completedat"></a> `completedAt` | `string` \| `null` | [rpc.ts:321](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L321) |
