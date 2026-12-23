[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / StandardSchemaLike

# Interface: StandardSchemaLike\<TOutput\>

Defined in: [workflow.ts:21](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L21)

## Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-toutput"></a> `TOutput` | `unknown` |

## Properties

| Property | Modifier | Type | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-standard"></a> `~standard` | `readonly` | `object` | [workflow.ts:22](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L22) |
| `~standard.validate` | `readonly` | (`value`) => \| \{ `value`: `TOutput`; `issues?`: `undefined`; \} \| \{ `issues`: readonly `object`[]; \} \| `Promise`\< \| \{ `value`: `TOutput`; `issues?`: `undefined`; \} \| \{ `issues`: readonly `object`[]; \}\> | [workflow.ts:23](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/workflow.ts#L23) |
