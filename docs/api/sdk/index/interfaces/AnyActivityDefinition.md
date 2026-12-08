[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [index](../README.md) / AnyActivityDefinition

# Interface: AnyActivityDefinition

Defined in: [sdk/src/define.ts:20](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L20)

## Extends

- [`ActivityDescriptor`](ActivityDescriptor.md)\<`unknown`, `unknown`\>

## Properties

| Property | Modifier | Type | Inherited from | Defined in |
| ------ | ------ | ------ | ------ | ------ |
| <a id="property-name"></a> `name` | `readonly` | `string` | [`ActivityDescriptor`](ActivityDescriptor.md).[`name`](ActivityDescriptor.md#property-name) | protocol/dist/workflow.d.ts:3 |
| <a id="property-queue"></a> `queue?` | `readonly` | `string` | [`ActivityDescriptor`](ActivityDescriptor.md).[`queue`](ActivityDescriptor.md#property-queue) | protocol/dist/workflow.d.ts:4 |
| <a id="property-allowinshadow"></a> `allowInShadow?` | `readonly` | `boolean` | [`ActivityDescriptor`](ActivityDescriptor.md).[`allowInShadow`](ActivityDescriptor.md#property-allowinshadow) | protocol/dist/workflow.d.ts:5 |
| <a id="property-retry"></a> `retry?` | `readonly` | `object` | [`ActivityDescriptor`](ActivityDescriptor.md).[`retry`](ActivityDescriptor.md#property-retry) | protocol/dist/workflow.d.ts:6 |
| `retry.maxAttempts?` | `public` | `number` | - | protocol/dist/workflow.d.ts:7 |
| <a id="property-timeoutms"></a> `timeoutMs?` | `readonly` | `number` | [`ActivityDescriptor`](ActivityDescriptor.md).[`timeoutMs`](ActivityDescriptor.md#property-timeoutms) | protocol/dist/workflow.d.ts:9 |
| <a id="property-__inputtype"></a> `__inputType?` | `readonly` | `unknown` | [`ActivityDescriptor`](ActivityDescriptor.md).[`__inputType`](ActivityDescriptor.md#property-__inputtype) | protocol/dist/workflow.d.ts:10 |
| <a id="property-__outputtype"></a> `__outputType?` | `readonly` | `unknown` | [`ActivityDescriptor`](ActivityDescriptor.md).[`__outputType`](ActivityDescriptor.md#property-__outputtype) | protocol/dist/workflow.d.ts:11 |
| <a id="property-input"></a> `input` | `readonly` | `StandardSchemaV1`\<`unknown`, `unknown`\> | - | [sdk/src/define.ts:21](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L21) |
| <a id="property-output"></a> `output?` | `readonly` | `StandardSchemaV1`\<`unknown`, `unknown`\> | - | [sdk/src/define.ts:22](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L22) |
| <a id="property-run"></a> `run` | `readonly` | (`ctx`, `input`) => `Promise`\<`unknown`\> | - | [sdk/src/define.ts:23](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L23) |
