[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [index](../README.md) / WorkflowDefinition

# Interface: WorkflowDefinition\<TInput, TOutput\>

Defined in: [sdk/src/define.ts:26](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L26)

## Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-tinput"></a> `TInput` | `unknown` |
| <a id="type-parameter-toutput"></a> `TOutput` | `unknown` |

## Properties

| Property | Modifier | Type | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-name"></a> `name` | `readonly` | `string` | [sdk/src/define.ts:27](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L27) |
| <a id="property-queue"></a> `queue` | `readonly` | `string` | [sdk/src/define.ts:28](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L28) |
| <a id="property-input"></a> `input` | `readonly` | `StandardSchemaV1`\<`unknown`, `TInput`\> | [sdk/src/define.ts:29](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L29) |
| <a id="property-output"></a> `output?` | `readonly` | `StandardSchemaV1`\<`unknown`, `TOutput`\> | [sdk/src/define.ts:30](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L30) |
| <a id="property-run"></a> `run` | `readonly` | (`ctx`, `input`) => `Promise`\<`TOutput`\> | [sdk/src/define.ts:31](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L31) |
