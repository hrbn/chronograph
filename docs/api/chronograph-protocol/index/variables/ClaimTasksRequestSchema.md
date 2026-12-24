[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / ClaimTasksRequestSchema

# Variable: ClaimTasksRequestSchema

```ts
const ClaimTasksRequestSchema: ZodObject<{
  queueName: ZodString;
  taskType: ZodEnum<{
     WORKFLOW_TURN: "WORKFLOW_TURN";
     ACTIVITY: "ACTIVITY";
  }>;
  limit: ZodDefault<ZodNumber>;
  leaseDurationMs: ZodDefault<ZodNumber>;
  waitMs: ZodDefault<ZodNumber>;
  workerId: ZodString;
}, $strip>;
```

Defined in: [rpc.ts:147](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L147)
