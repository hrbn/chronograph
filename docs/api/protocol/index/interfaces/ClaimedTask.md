[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / ClaimedTask

# Interface: ClaimedTask

Defined in: [rpc.ts:120](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L120)

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-id"></a> `id` | `string` | [rpc.ts:121](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L121) |
| <a id="property-tenantid"></a> `tenantId` | `string` | [rpc.ts:122](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L122) |
| <a id="property-namespace"></a> `namespace` | `string` | [rpc.ts:123](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L123) |
| <a id="property-queuename"></a> `queueName` | `string` | [rpc.ts:124](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L124) |
| <a id="property-queuemode"></a> `queueMode` | [`QueueMode`](../type-aliases/QueueMode.md) | [rpc.ts:125](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L125) |
| <a id="property-tasktype"></a> `taskType` | [`TaskType`](../type-aliases/TaskType.md) | [rpc.ts:126](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L126) |
| <a id="property-runid"></a> `runId` | `string` | [rpc.ts:127](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L127) |
| <a id="property-workflowname"></a> `workflowName` | `string` | [rpc.ts:128](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L128) |
| <a id="property-isshadow"></a> `isShadow` | `boolean` | [rpc.ts:129](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L129) |
| <a id="property-mockoverrides"></a> `mockOverrides` | [`MockOverridesMap`](../type-aliases/MockOverridesMap.md) | [rpc.ts:130](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L130) |
| <a id="property-scheduledseq"></a> `scheduledSeq` | `number` \| `null` | [rpc.ts:131](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L131) |
| <a id="property-commandid"></a> `commandId` | `string` \| `null` | [rpc.ts:132](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L132) |
| <a id="property-activityname"></a> `activityName` | `string` \| `null` | [rpc.ts:133](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L133) |
| <a id="property-payload"></a> `payload` | [`EncodedPayload`](EncodedPayload.md) | [rpc.ts:134](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L134) |
| <a id="property-fencetoken"></a> `fenceToken` | `string` | [rpc.ts:135](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L135) |
| <a id="property-attempt"></a> `attempt` | `number` | [rpc.ts:136](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L136) |
| <a id="property-maxattempts"></a> `maxAttempts` | `number` | [rpc.ts:137](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L137) |
| <a id="property-timeoutms"></a> `timeoutMs?` | `number` | [rpc.ts:138](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L138) |
| <a id="property-activityinvocationindex"></a> `activityInvocationIndex?` | `number` | [rpc.ts:139](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L139) |
| <a id="property-leaseduntil"></a> `leasedUntil` | `string` | [rpc.ts:140](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L140) |
| <a id="property-lastseq"></a> `lastSeq` | `number` | [rpc.ts:141](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L141) |
| <a id="property-scheduledat"></a> `scheduledAt?` | `string` | [rpc.ts:142](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L142) |
| <a id="property-servernow"></a> `serverNow?` | `string` | [rpc.ts:143](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L143) |
| <a id="property-tracecontext"></a> `traceContext` | [`TraceContext`](TraceContext.md) \| `null` | [rpc.ts:144](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L144) |
