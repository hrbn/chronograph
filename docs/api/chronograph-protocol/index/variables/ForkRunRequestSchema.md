[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / ForkRunRequestSchema

# Variable: ForkRunRequestSchema

```ts
const ForkRunRequestSchema: ZodObject<{
  forkedFromSeq: ZodNumber;
  overrideSeq: ZodOptional<ZodNumber>;
  stepOverride: ZodOptional<ZodUnknown>;
  syntheticSignals: ZodDefault<ZodArray<ZodObject<{
     signalName: ZodString;
     payload: ZodUnknown;
  }, $strip>>>;
  activityMocks: ZodDefault<ZodRecord<ZodString, ZodUnion<readonly [ZodObject<{
     output: ZodOptional<ZodUnknown>;
     error: ZodOptional<ZodString>;
     invocationIndex: ZodOptional<ZodNumber>;
   }, $strip>, ZodArray<ZodObject<{
     output: ZodOptional<ZodUnknown>;
     error: ZodOptional<ZodString>;
     invocationIndex: ZodOptional<ZodNumber>;
  }, $strip>>]>>>;
  reason: ZodOptional<ZodString>;
}, $strip>;
```

Defined in: [rpc.ts:259](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L259)
