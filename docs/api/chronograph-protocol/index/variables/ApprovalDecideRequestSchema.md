[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / ApprovalDecideRequestSchema

# Variable: ApprovalDecideRequestSchema

```ts
const ApprovalDecideRequestSchema: ZodObject<{
  challengeId: ZodOptional<ZodString>;
  decision: ZodEnum<{
     APPROVED: "APPROVED";
     REJECTED: "REJECTED";
  }>;
  reason: ZodOptional<ZodString>;
  assertion: ZodOptional<ZodUnknown>;
}, $strip>;
```

Defined in: [rpc.ts:299](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L299)
