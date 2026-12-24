[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [telemetry](../README.md) / withLinkedSpan

# Function: withLinkedSpan()

```ts
function withLinkedSpan<T>(
   tracer, 
   name, 
   opts, 
   fn
): Promise<T>;
```

Defined in: [telemetry/tracing.ts:57](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/telemetry/tracing.ts#L57)

## Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-t"></a> `T` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `tracer` | `Tracer` |
| `name` | `string` |
| `opts` | \{ `kind?`: `SpanKind`; `links?`: ( \| [`TraceContext`](../../index/interfaces/TraceContext.md) \| `null` \| `undefined`)[]; `attributes?`: `Record`\<`string`, `string` \| `number` \| `boolean`\>; \} |
| `opts.kind?` | `SpanKind` |
| `opts.links?` | ( \| [`TraceContext`](../../index/interfaces/TraceContext.md) \| `null` \| `undefined`)[] |
| `opts.attributes?` | `Record`\<`string`, `string` \| `number` \| `boolean`\> |
| `fn` | (`span`) => `Promise`\<`T`\> |

## Returns

`Promise`\<`T`\>
