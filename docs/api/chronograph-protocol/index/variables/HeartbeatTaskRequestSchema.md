[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / HeartbeatTaskRequestSchema

# Variable: HeartbeatTaskRequestSchema

```ts
const HeartbeatTaskRequestSchema: ZodObject<{
  fenceToken: ZodString;
  leaseDurationMs: ZodDefault<ZodNumber>;
  progress: ZodOptional<ZodUnknown>;
}, $strip>;
```

Defined in: [rpc.ts:162](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L162)
