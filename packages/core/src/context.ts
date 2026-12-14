export type {
  ActivityCallOptions,
  ActivityDescriptor,
  ApprovalResult,
  DurationInput,
  StandardSchemaLike,
  WaitForApprovalOptions,
  WaitForSignalOptions,
  WorkflowContext,
} from "@hrbn/chronograph-protocol";
import type { DurationInput } from "@hrbn/chronograph-protocol";

export function parseDurationMs(input: DurationInput): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error(`Invalid duration ms: ${String(input)}`);
    }
    return Math.floor(input);
  }
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(input);
  if (!match) {
    throw new Error(`Invalid duration string: "${input}"`);
  }
  const value = Number(match[1]);
  const unit = match[2];
  switch (unit) {
    case "ms":
      return value;
    case "s":
      return value * 1_000;
    case "m":
      return value * 60_000;
    case "h":
      return value * 3_600_000;
    case "d":
      return value * 86_400_000;
    default:
      throw new Error(`Unsupported duration unit: "${String(unit)}"`);
  }
}

export class ContinueAsNewSignal {
  readonly nextInput: unknown;
  constructor(nextInput: unknown) {
    this.nextInput = nextInput;
  }
}
