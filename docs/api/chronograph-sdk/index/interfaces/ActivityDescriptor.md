[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [index](../README.md) / ActivityDescriptor

# Interface: ActivityDescriptor\<TInput, TOutput\>

Defined in: protocol/dist/workflow.d.ts:2

## Extended by

- [`ActivityDefinition`](ActivityDefinition.md)
- [`AnyActivityDefinition`](AnyActivityDefinition.md)

## Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-tinput"></a> `TInput` | `unknown` |
| <a id="type-parameter-toutput"></a> `TOutput` | `unknown` |

## Properties

| Property | Modifier | Type | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-name"></a> `name` | `readonly` | `string` | protocol/dist/workflow.d.ts:3 |
| <a id="property-queue"></a> `queue?` | `readonly` | `string` | protocol/dist/workflow.d.ts:4 |
| <a id="property-allowinshadow"></a> `allowInShadow?` | `readonly` | `boolean` | protocol/dist/workflow.d.ts:5 |
| <a id="property-retry"></a> `retry?` | `readonly` | `object` | protocol/dist/workflow.d.ts:6 |
| `retry.maxAttempts?` | `public` | `number` | protocol/dist/workflow.d.ts:7 |
| <a id="property-timeoutms"></a> `timeoutMs?` | `readonly` | `number` | protocol/dist/workflow.d.ts:9 |
| <a id="property-__inputtype"></a> `__inputType?` | `readonly` | `TInput` | protocol/dist/workflow.d.ts:10 |
| <a id="property-__outputtype"></a> `__outputType?` | `readonly` | `TOutput` | protocol/dist/workflow.d.ts:11 |
