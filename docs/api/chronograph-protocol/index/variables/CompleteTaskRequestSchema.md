[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / CompleteTaskRequestSchema

# Variable: CompleteTaskRequestSchema

```ts
const CompleteTaskRequestSchema: ZodDiscriminatedUnion<[ZodObject<{
  taskType: ZodLiteral<"ACTIVITY">;
  fenceToken: ZodString;
  workerBuildId: ZodString;
  output: ZodObject<{
     v: ZodLiteral<1>;
     encoding: ZodLiteral<"superjson">;
     data: ZodUnknown;
     meta: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
  }, $strip>;
  traceContext: ZodOptional<ZodNullable<ZodObject<{
     traceparent: ZodString;
     tracestate: ZodOptional<ZodString>;
  }, $strip>>>;
}, $strip>, ZodObject<{
  taskType: ZodLiteral<"WORKFLOW_TURN">;
  fenceToken: ZodString;
  expectedLastSeq: ZodNumber;
  workerBuildId: ZodString;
  outcome: ZodEnum<{
     SUSPEND: "SUSPEND";
     COMPLETE: "COMPLETE";
     CONTINUE_AS_NEW: "CONTINUE_AS_NEW";
     FAIL: "FAIL";
     QUARANTINE: "QUARANTINE";
  }>;
  commands: ZodDefault<ZodArray<ZodDiscriminatedUnion<[ZodObject<{
     type: ZodLiteral<...>;
     commandId: ZodString;
     activityName: ZodString;
     queueName: ZodOptional<...>;
     input: ZodObject<..., ...>;
     maxAttempts: ZodNumber;
     timeoutMs: ZodOptional<...>;
   }, $strip>, ZodObject<{
     type: ZodLiteral<...>;
     commandId: ZodString;
     timerKey: ZodString;
     kind: ZodEnum<...>;
     fireAt: ZodString;
   }, $strip>, ZodObject<{
     type: ZodLiteral<...>;
     commandId: ZodString;
     scheduledSeq: ZodNumber;
     timerKey: ZodString;
     reason: ZodString;
  }, $strip>], "type">>>;
  output: ZodOptional<ZodObject<{
     v: ZodLiteral<1>;
     encoding: ZodLiteral<"superjson">;
     data: ZodUnknown;
     meta: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
  }, $strip>>;
  nextInput: ZodOptional<ZodObject<{
     v: ZodLiteral<1>;
     encoding: ZodLiteral<"superjson">;
     data: ZodUnknown;
     meta: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
  }, $strip>>;
  error: ZodOptional<ZodObject<{
     name: ZodString;
     message: ZodString;
     code: ZodString;
     retryable: ZodBoolean;
     stack: ZodOptional<ZodString>;
     details: ZodOptional<ZodRecord<ZodString, ZodUnknown>>;
  }, $strip>>;
  quarantineDiff: ZodOptional<ZodObject<{
     seq: ZodNumber;
     commandId: ZodString;
     expected: ZodString;
     actual: ZodString;
     originalBuildId: ZodNullable<ZodString>;
     replayBuildId: ZodNullable<ZodString>;
  }, $strip>>;
  hasRaceResolution: ZodDefault<ZodBoolean>;
  traceContext: ZodOptional<ZodNullable<ZodObject<{
     traceparent: ZodString;
     tracestate: ZodOptional<ZodString>;
  }, $strip>>>;
}, $strip>], "taskType">;
```

Defined in: [rpc.ts:199](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L199)
