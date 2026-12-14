[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / SerializedErrorEnvelopeSchema

# Variable: SerializedErrorEnvelopeSchema

```ts
const SerializedErrorEnvelopeSchema: ZodObject<{
  name: ZodString;
  message: ZodString;
  code: ZodString;
  retryable: ZodBoolean;
  stack: ZodOptional<ZodString>;
  details: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
}, $strip>;
```

Defined in: [rpc.ts:27](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L27)
