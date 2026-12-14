[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-core](../README.md) / ReplayTurnResult

# Type Alias: ReplayTurnResult

```ts
type ReplayTurnResult = 
  | {
  kind: "SUSPEND";
  commands: WorkflowCommand[];
  hasRaceResolution: boolean;
}
  | {
  kind: "COMPLETE";
  output: unknown;
  commands: WorkflowCommand[];
  hasRaceResolution: boolean;
}
  | {
  kind: "CONTINUE_AS_NEW";
  nextInput: unknown;
  commands: WorkflowCommand[];
  hasRaceResolution: boolean;
}
  | {
  kind: "FAIL";
  error: SerializedErrorEnvelope;
  commands: WorkflowCommand[];
  hasRaceResolution: boolean;
}
  | {
  kind: "QUARANTINE";
  diff: QuarantineDiff;
};
```

Defined in: [core/src/replayer.ts:30](https://github.com/hrbn/chronograph/blob/main/packages/core/src/replayer.ts#L30)
