[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / StartRunRequestSchema

# Variable: StartRunRequestSchema

```ts
const StartRunRequestSchema: ZodObject<{
  workflowName: ZodString;
  workflowId: ZodOptional<ZodString>;
  namespace: ZodDefault<ZodString>;
  queueName: ZodDefault<ZodString>;
  idempotencyKey: ZodOptional<ZodString>;
  input: ZodObject<{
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

Defined in: [rpc.ts:238](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L238)
