[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / EncodedPayloadSchema

# Variable: EncodedPayloadSchema

```ts
const EncodedPayloadSchema: ZodObject<{
  v: ZodLiteral<1>;
  encoding: ZodLiteral<"superjson">;
  data: ZodUnknown;
  meta: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
}, $strip>;
```

Defined in: [rpc.ts:20](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L20)
