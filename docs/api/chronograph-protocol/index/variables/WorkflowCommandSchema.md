[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / WorkflowCommandSchema

# Variable: WorkflowCommandSchema

```ts
const WorkflowCommandSchema: ZodDiscriminatedUnion<[ZodObject<{
  type: ZodLiteral<"SCHEDULE_ACTIVITY">;
  commandId: ZodString;
  activityName: ZodString;
  queueName: ZodOptional<ZodString>;
  input: ZodObject<{
     v: ZodLiteral<1>;
     encoding: ZodLiteral<"superjson">;
     data: ZodUnknown;
     meta: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
  }, $strip>;
  maxAttempts: ZodNumber;
  timeoutMs: ZodOptional<ZodNumber>;
}, $strip>, ZodObject<{
  type: ZodLiteral<"START_TIMER">;
  commandId: ZodString;
  timerKey: ZodString;
  kind: ZodEnum<{
     SIGNAL_TIMEOUT: "SIGNAL_TIMEOUT";
     SLEEP: "SLEEP";
     APPROVAL_TIMEOUT: "APPROVAL_TIMEOUT";
  }>;
  fireAt: ZodString;
}, $strip>, ZodObject<{
  type: ZodLiteral<"CANCEL_TIMER">;
  commandId: ZodString;
  scheduledSeq: ZodNumber;
  timerKey: ZodString;
  reason: ZodString;
}, $strip>], "type">;
```

Defined in: [rpc.ts:45](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L45)
