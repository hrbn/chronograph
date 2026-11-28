import type { ApprovalDecision, WebAuthnReceipt } from "@chronograph/protocol";

export interface ActivityDescriptor<TInput = unknown, TOutput = unknown> {
  readonly name: string;
  readonly queue?: string;
  readonly allowInShadow?: boolean;
  readonly retry?: { maxAttempts?: number };
  readonly timeoutMs?: number;
  readonly __inputType?: TInput;
  readonly __outputType?: TOutput;
}

export interface ActivityCallOptions {
  queue?: string;
  retry?: { maxAttempts?: number };
  timeoutMs?: number;
}

export type DurationInput = number | `${number}ms` | `${number}s` | `${number}m` | `${number}h` | `${number}d`;

export interface StandardSchemaLike<TOutput = unknown> {
  readonly "~standard": {
    readonly validate: (
      value: unknown,
    ) =>
      | { readonly value: TOutput; readonly issues?: undefined }
      | { readonly issues: ReadonlyArray<{ readonly message: string }> }
      | Promise<
          | { readonly value: TOutput; readonly issues?: undefined }
          | { readonly issues: ReadonlyArray<{ readonly message: string }> }
        >;
  };
}

export interface WaitForSignalOptions {
  timeout?: DurationInput;
}

export interface WaitForApprovalOptions {
  requiredRole: string;
  requirePasskey?: boolean;
  timeout?: DurationInput;
  payload: unknown;
}

export interface ApprovalResult {
  decision: ApprovalDecision;
  actorId: string;
  reason: string | null;
  receipt: WebAuthnReceipt | null;
}

export interface WorkflowContext {
  activity<TInput, TOutput>(
    def: ActivityDescriptor<TInput, TOutput>,
    input: TInput,
    opts?: ActivityCallOptions,
  ): Promise<TOutput>;

  sleep(key: string, duration: DurationInput): Promise<void>;

  waitForSignal<TPayload>(
    signalName: string,
    schema: StandardSchemaLike<TPayload>,
    opts?: WaitForSignalOptions,
  ): Promise<TPayload>;
  waitForSignal<TPayload = unknown>(
    signalName: string,
    opts?: WaitForSignalOptions,
  ): Promise<TPayload>;

  waitForApproval(key: string, opts: WaitForApprovalOptions): Promise<ApprovalResult>;

  now(): Promise<Date>;

  randomUuid(): Promise<string>;

  patched(patchId: string): Promise<boolean>;

  continueAsNew(nextInput: unknown): Promise<never>;

  all<T extends Record<string, (ctx: WorkflowContext) => Promise<unknown>>>(
    branches: T,
  ): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }>;

  race<T extends Record<string, (ctx: WorkflowContext) => Promise<unknown>>>(
    branches: T,
  ): Promise<{ [K in keyof T]: { winner: K; value: Awaited<ReturnType<T[K]>> } }[keyof T]>;
}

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
