[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / CompleteActivityRequestSchema

# Variable: CompleteActivityRequestSchema

```ts
const CompleteActivityRequestSchema: ZodObject<{
  taskType: ZodLiteral<"ACTIVITY">;
  fenceToken: ZodString;
  workerBuildId: ZodString;
  output: ZodObject<{
     v: ZodLiteral<1>;
     encoding: ZodLiteral<"superjson">;
     data: ZodUnknown;
     meta: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
  }, $strip>;
  traceContext: ZodOptional<ZodNullable<ZodObject<{
     traceparent: ZodString;
     tracestate: ZodOptional<ZodString>;
  }, $strip>>>;
}, $strip>;
```

Defined in: [rpc.ts:176](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L176)
