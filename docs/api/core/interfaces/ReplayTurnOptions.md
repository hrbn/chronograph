[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@chronograph/core](../README.md) / ReplayTurnOptions

# Interface: ReplayTurnOptions

Defined in: [core/src/replayer.ts:37](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/replayer.ts#L37)

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-workflowrun"></a> `workflowRun` | (`ctx`, `input`) => `Promise`\<`unknown`\> | [core/src/replayer.ts:38](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/replayer.ts#L38) |
| <a id="property-input"></a> `input` | `unknown` | [core/src/replayer.ts:39](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/replayer.ts#L39) |
| <a id="property-history"></a> `history` | [`WorkflowEvent`](../../protocol/index/type-aliases/WorkflowEvent.md)[] | [core/src/replayer.ts:40](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/replayer.ts#L40) |
| <a id="property-workerbuildid"></a> `workerBuildId` | `string` | [core/src/replayer.ts:41](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/replayer.ts#L41) |
| <a id="property-codec"></a> `codec?` | [`PayloadCodec`](../../protocol/index/interfaces/PayloadCodec.md) | [core/src/replayer.ts:42](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/replayer.ts#L42) |
| <a id="property-nowfn"></a> `nowFn?` | () => `Date` | [core/src/replayer.ts:43](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/replayer.ts#L43) |
| <a id="property-uuidfn"></a> `uuidFn?` | () => `string` | [core/src/replayer.ts:44](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/replayer.ts#L44) |
| <a id="property-maxmicrotaskticks"></a> `maxMicrotaskTicks?` | `number` | [core/src/replayer.ts:45](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/replayer.ts#L45) |
