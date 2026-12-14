[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / QuarantineDiffSchema

# Variable: QuarantineDiffSchema

```ts
const QuarantineDiffSchema: ZodObject<{
  seq: ZodNumber;
  commandId: ZodString;
  expected: ZodString;
  actual: ZodString;
  originalBuildId: ZodNullable<ZodString>;
  replayBuildId: ZodNullable<ZodString>;
}, $strip>;
```

Defined in: [rpc.ts:36](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L36)
