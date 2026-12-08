[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / ActivityDescriptor

# Interface: ActivityDescriptor\<TInput, TOutput\>

Defined in: [workflow.ts:3](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L3)

## Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-tinput"></a> `TInput` | `unknown` |
| <a id="type-parameter-toutput"></a> `TOutput` | `unknown` |

## Properties

| Property | Modifier | Type | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-name"></a> `name` | `readonly` | `string` | [workflow.ts:4](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L4) |
| <a id="property-queue"></a> `queue?` | `readonly` | `string` | [workflow.ts:5](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L5) |
| <a id="property-allowinshadow"></a> `allowInShadow?` | `readonly` | `boolean` | [workflow.ts:6](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L6) |
| <a id="property-retry"></a> `retry?` | `readonly` | `object` | [workflow.ts:7](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L7) |
| `retry.maxAttempts?` | `public` | `number` | [workflow.ts:7](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L7) |
| <a id="property-timeoutms"></a> `timeoutMs?` | `readonly` | `number` | [workflow.ts:8](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L8) |
| <a id="property-__inputtype"></a> `__inputType?` | `readonly` | `TInput` | [workflow.ts:9](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L9) |
| <a id="property-__outputtype"></a> `__outputType?` | `readonly` | `TOutput` | [workflow.ts:10](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L10) |
