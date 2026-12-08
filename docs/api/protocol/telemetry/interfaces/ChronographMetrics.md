[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [telemetry](../README.md) / ChronographMetrics

# Interface: ChronographMetrics

Defined in: [telemetry/metrics.ts:21](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L21)

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-registry"></a> `registry` | `Registry` | [telemetry/metrics.ts:22](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L22) |
| <a id="property-transitionstotal"></a> `transitionsTotal` | `Counter`\<`"workflow_name"` \| `"status"`\> | [telemetry/metrics.ts:23](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L23) |
| <a id="property-leasereclaimstotal"></a> `leaseReclaimsTotal` | `Counter`\<`"queue_name"`\> | [telemetry/metrics.ts:24](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L24) |
| <a id="property-fencerejectionstotal"></a> `fenceRejectionsTotal` | `Counter`\<`"task_type"`\> | [telemetry/metrics.ts:25](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L25) |
| <a id="property-deadlettertaskstotal"></a> `deadLetterTasksTotal` | `Counter`\<`"queue_name"` \| `"task_type"` \| `"error_class"`\> | [telemetry/metrics.ts:26](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L26) |
| <a id="property-nondeterminismquarantinestotal"></a> `nondeterminismQuarantinesTotal` | `Counter`\<`"workflow_name"`\> | [telemetry/metrics.ts:27](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L27) |
| <a id="property-authfailurestotal"></a> `authFailuresTotal` | `Counter`\<`"status"` \| `"error_class"`\> | [telemetry/metrics.ts:28](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L28) |
| <a id="property-scheduletostartseconds"></a> `scheduleToStartSeconds` | `Histogram`\<`"queue_name"` \| `"task_type"`\> | [telemetry/metrics.ts:29](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L29) |
| <a id="property-replaydurationseconds"></a> `replayDurationSeconds` | `Histogram`\<`"phase"`\> | [telemetry/metrics.ts:30](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L30) |
| <a id="property-historyeventscount"></a> `historyEventsCount` | `Histogram`\<`"workflow_name"`\> | [telemetry/metrics.ts:31](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L31) |
| <a id="property-timerfirelagseconds"></a> `timerFireLagSeconds` | `Histogram`\<`never`\> | [telemetry/metrics.ts:32](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L32) |
| <a id="property-dbpoolwaitseconds"></a> `dbPoolWaitSeconds` | `Histogram`\<`never`\> | [telemetry/metrics.ts:33](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L33) |
| <a id="property-workerdraindurationseconds"></a> `workerDrainDurationSeconds` | `Histogram`\<`never`\> | [telemetry/metrics.ts:34](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L34) |
| <a id="property-taskqueuedepth"></a> `taskQueueDepth` | `Gauge`\<`"queue_name"` \| `"status"`\> | [telemetry/metrics.ts:35](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L35) |
| <a id="property-schedulerlastticktimestampseconds"></a> `schedulerLastTickTimestampSeconds` | `Gauge`\<`never`\> | [telemetry/metrics.ts:36](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L36) |
| <a id="property-redisdegraded"></a> `redisDegraded` | `Gauge`\<`never`\> | [telemetry/metrics.ts:37](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L37) |
| <a id="property-taskqueuedeadtuples"></a> `taskQueueDeadTuples` | `Gauge`\<`never`\> | [telemetry/metrics.ts:38](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/telemetry/metrics.ts#L38) |
