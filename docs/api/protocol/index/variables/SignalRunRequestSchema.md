[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / SignalRunRequestSchema

# Variable: SignalRunRequestSchema

```ts
const SignalRunRequestSchema: ZodObject<{
  signalName: ZodString;
  idempotencyKey: ZodString;
  namespace: ZodDefault<ZodString>;
  payload: ZodObject<{
     v: ZodLiteral<1>;
     encoding: ZodLiteral<"superjson">;
     data: ZodUnknown;
     meta: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
  }, $strip>;
}, $strip>;
```

Defined in: [rpc.ts:250](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/rpc.ts#L250)
