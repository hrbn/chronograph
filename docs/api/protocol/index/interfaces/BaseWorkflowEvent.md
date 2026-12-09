[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / BaseWorkflowEvent

# Interface: BaseWorkflowEvent\<TType, TPayload\>

Defined in: [events.ts:58](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L58)

## Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-ttype"></a> `TType` *extends* `string` |
| <a id="type-parameter-tpayload"></a> `TPayload` |

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-runid"></a> `runId` | `string` | [events.ts:59](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L59) |
| <a id="property-seq"></a> `seq` | `number` | [events.ts:60](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L60) |
| <a id="property-tenantid"></a> `tenantId` | `string` | [events.ts:61](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L61) |
| <a id="property-eventtype"></a> `eventType` | `TType` | [events.ts:62](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L62) |
| <a id="property-commandid"></a> `commandId` | `string` \| `null` | [events.ts:63](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L63) |
| <a id="property-scheduledseq"></a> `scheduledSeq` | `number` \| `null` | [events.ts:64](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L64) |
| <a id="property-workerbuildid"></a> `workerBuildId` | `string` \| `null` | [events.ts:65](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L65) |
| <a id="property-payload"></a> `payload` | `TPayload` | [events.ts:66](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L66) |
| <a id="property-tracecontext"></a> `traceContext` | [`TraceContext`](TraceContext.md) \| `null` | [events.ts:67](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L67) |
| <a id="property-createdat"></a> `createdAt` | `string` | [events.ts:68](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/events.ts#L68) |
