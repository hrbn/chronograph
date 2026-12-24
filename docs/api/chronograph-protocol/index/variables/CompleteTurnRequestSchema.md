[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-protocol](../../README.md) / [index](../README.md) / CompleteTurnRequestSchema

# Variable: CompleteTurnRequestSchema

```ts
const CompleteTurnRequestSchema: ZodObject<{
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
     type: ZodLiteral<"SCHEDULE_ACTIVITY">;
     commandId: ZodString;
     activityName: ZodString;
     queueName: ZodOptional<ZodString>;
     input: ZodObject<{
        v: ZodLiteral<...>;
        encoding: ZodLiteral<...>;
        data: ZodUnknown;
        meta: ZodOptional<...>;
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
}, $strip>;
```

Defined in: [rpc.ts:184](https://github.com/hrbn/chronograph/blob/main/packages/protocol/src/rpc.ts#L184)
