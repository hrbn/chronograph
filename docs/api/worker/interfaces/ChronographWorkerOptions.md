[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@chronograph/worker](../README.md) / ChronographWorkerOptions

# Interface: ChronographWorkerOptions

Defined in: [worker/src/worker.ts:22](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L22)

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-transport"></a> `transport` | [`WorkerTransport`](WorkerTransport.md) | [worker/src/worker.ts:23](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L23) |
| <a id="property-queuename"></a> `queueName` | `string` | [worker/src/worker.ts:24](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L24) |
| <a id="property-queuemode"></a> `queueMode?` | [`QueueMode`](../../protocol/index/type-aliases/QueueMode.md) | [worker/src/worker.ts:25](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L25) |
| <a id="property-workerid"></a> `workerId?` | `string` | [worker/src/worker.ts:26](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L26) |
| <a id="property-workerbuildid"></a> `workerBuildId?` | `string` | [worker/src/worker.ts:27](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L27) |
| <a id="property-workflows"></a> `workflows?` | readonly [`AnyWorkflowDefinition`](../../sdk/index/interfaces/AnyWorkflowDefinition.md)[] | [worker/src/worker.ts:28](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L28) |
| <a id="property-activities"></a> `activities?` | readonly [`AnyActivityDefinition`](../../sdk/index/interfaces/AnyActivityDefinition.md)[] | [worker/src/worker.ts:29](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L29) |
| <a id="property-leasedurationms"></a> `leaseDurationMs?` | `number` | [worker/src/worker.ts:30](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L30) |
| <a id="property-pollwaitms"></a> `pollWaitMs?` | `number` | [worker/src/worker.ts:31](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L31) |
| <a id="property-draintimeoutms"></a> `drainTimeoutMs?` | `number` | [worker/src/worker.ts:32](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L32) |
| <a id="property-maxbatchsize"></a> `maxBatchSize?` | `number` | [worker/src/worker.ts:33](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L33) |
| <a id="property-concurrency"></a> `concurrency?` | `number` | [worker/src/worker.ts:34](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L34) |
| <a id="property-codec"></a> `codec?` | [`PayloadCodec`](../../protocol/index/interfaces/PayloadCodec.md) | [worker/src/worker.ts:35](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L35) |
| <a id="property-metrics"></a> `metrics?` | [`ChronographMetrics`](../../protocol/telemetry/interfaces/ChronographMetrics.md) | [worker/src/worker.ts:36](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L36) |
| <a id="property-onerror"></a> `onError?` | (`err`) => `void` | [worker/src/worker.ts:37](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L37) |
