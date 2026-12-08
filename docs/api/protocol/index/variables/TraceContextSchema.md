[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / TraceContextSchema

# Variable: TraceContextSchema

```ts
const TraceContextSchema: ZodObject<{
  traceparent: ZodString;
  tracestate: ZodOptional<ZodString>;
}, $strip>;
```

Defined in: [rpc.ts:15](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L15)
