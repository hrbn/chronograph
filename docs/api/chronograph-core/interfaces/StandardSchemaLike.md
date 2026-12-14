[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-core](../README.md) / StandardSchemaLike

# Interface: StandardSchemaLike\<TOutput\>

Defined in: protocol/dist/workflow.d.ts:21

## Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-toutput"></a> `TOutput` | `unknown` |

## Properties

| Property | Modifier | Type | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-standard"></a> `~standard` | `readonly` | `object` | protocol/dist/workflow.d.ts:22 |
| `~standard.validate` | `readonly` | (`value`) => \| \{ `value`: `TOutput`; `issues?`: `undefined`; \} \| \{ `issues`: readonly `object`[]; \} \| `Promise`\< \| \{ `value`: `TOutput`; `issues?`: `undefined`; \} \| \{ `issues`: readonly `object`[]; \}\> | protocol/dist/workflow.d.ts:23 |
