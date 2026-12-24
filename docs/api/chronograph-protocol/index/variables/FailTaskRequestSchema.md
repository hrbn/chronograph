[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / FailTaskRequestSchema

# Variable: FailTaskRequestSchema

```ts
const FailTaskRequestSchema: ZodObject<{
  fenceToken: ZodString;
  workerBuildId: ZodString;
  error: ZodObject<{
     name: ZodString;
     message: ZodString;
     code: ZodString;
     retryable: ZodBoolean;
     stack: ZodOptional<ZodString>;
     details: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
  }, $strip>;
  retryable: ZodBoolean;
}, $strip>;
```

Defined in: [rpc.ts:208](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L208)
