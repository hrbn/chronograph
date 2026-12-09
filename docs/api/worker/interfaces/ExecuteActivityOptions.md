[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@chronograph/worker](../README.md) / ExecuteActivityOptions

# Interface: ExecuteActivityOptions

Defined in: [worker/src/activity-runner.ts:47](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/activity-runner.ts#L47)

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-task"></a> `task` | [`ClaimedTask`](../../protocol/index/interfaces/ClaimedTask.md) | [worker/src/activity-runner.ts:48](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/activity-runner.ts#L48) |
| <a id="property-activity"></a> `activity` | [`AnyActivityDefinition`](../../sdk/index/interfaces/AnyActivityDefinition.md) | [worker/src/activity-runner.ts:49](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/activity-runner.ts#L49) |
| <a id="property-workerqueuemode"></a> `workerQueueMode` | [`QueueMode`](../../protocol/index/type-aliases/QueueMode.md) | [worker/src/activity-runner.ts:50](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/activity-runner.ts#L50) |
| <a id="property-workerbuildid"></a> `workerBuildId` | `string` | [worker/src/activity-runner.ts:51](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/activity-runner.ts#L51) |
| <a id="property-leasedurationms"></a> `leaseDurationMs` | `number` | [worker/src/activity-runner.ts:52](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/activity-runner.ts#L52) |
| <a id="property-transport"></a> `transport` | [`WorkerTransport`](WorkerTransport.md) | [worker/src/activity-runner.ts:53](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/activity-runner.ts#L53) |
| <a id="property-codec"></a> `codec?` | [`PayloadCodec`](../../protocol/index/interfaces/PayloadCodec.md) | [worker/src/activity-runner.ts:54](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/activity-runner.ts#L54) |
| <a id="property-externalabortsignal"></a> `externalAbortSignal?` | `AbortSignal` | [worker/src/activity-runner.ts:55](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/activity-runner.ts#L55) |
