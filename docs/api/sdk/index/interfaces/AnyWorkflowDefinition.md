[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [index](../README.md) / AnyWorkflowDefinition

# Interface: AnyWorkflowDefinition

Defined in: [sdk/src/define.ts:34](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L34)

## Properties

| Property | Modifier | Type | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-name"></a> `name` | `readonly` | `string` | [sdk/src/define.ts:35](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L35) |
| <a id="property-queue"></a> `queue` | `readonly` | `string` | [sdk/src/define.ts:36](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L36) |
| <a id="property-input"></a> `input` | `readonly` | `StandardSchemaV1`\<`unknown`, `unknown`\> | [sdk/src/define.ts:37](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L37) |
| <a id="property-output"></a> `output?` | `readonly` | `StandardSchemaV1`\<`unknown`, `unknown`\> | [sdk/src/define.ts:38](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L38) |
| <a id="property-run"></a> `run` | `readonly` | (`ctx`, `input`) => `Promise`\<`unknown`\> | [sdk/src/define.ts:39](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L39) |
