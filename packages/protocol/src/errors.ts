export interface SerializedErrorEnvelope {
  name: string;
  message: string;
  code: string;
  retryable: boolean;
  stack?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

export class ChronographError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    opts: { code: string; retryable: boolean; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = new.target.name;
    this.code = opts.code;
    this.retryable = opts.retryable;
    if (opts.details !== undefined) {
      this.details = opts.details;
    }
  }

  toEnvelope(): SerializedErrorEnvelope {
    const env: SerializedErrorEnvelope = {
      name: this.name,
      message: this.message,
      code: this.code,
      retryable: this.retryable,
    };
    if (this.stack !== undefined) env.stack = this.stack;
    if (this.details !== undefined) env.details = this.details;
    return env;
  }
}

export class NonRetryableError extends ChronographError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, {
      code: "NON_RETRYABLE",
      retryable: false,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class ActivityFailureError extends ChronographError {
  readonly activityName: string;
  readonly attempt: number;

  constructor(
    message: string,
    opts: { activityName: string; attempt: number; retryable?: boolean; details?: Record<string, unknown> },
  ) {
    super(message, {
      code: "ACTIVITY_FAILURE",
      retryable: opts.retryable ?? false,
      details: {
        activityName: opts.activityName,
        attempt: opts.attempt,
        ...(opts.details ?? {}),
      },
    });
    this.activityName = opts.activityName;
    this.attempt = opts.attempt;
  }
}

export class ApprovalExpiredError extends ChronographError {
  readonly approvalKey: string;

  constructor(approvalKey: string, message?: string) {
    super(message ?? `Approval "${approvalKey}" expired before a decision was recorded`, {
      code: "APPROVAL_EXPIRED",
      retryable: false,
      details: { approvalKey },
    });
    this.approvalKey = approvalKey;
  }
}

export class SignalTimeoutError extends ChronographError {
  readonly signalName: string;

  constructor(signalName: string, message?: string) {
    super(message ?? `Timed out waiting for signal "${signalName}"`, {
      code: "SIGNAL_TIMEOUT",
      retryable: false,
      details: { signalName },
    });
    this.signalName = signalName;
  }
}

export class UnmockedShadowActivityError extends ChronographError {
  readonly activityName: string;

  constructor(activityName: string) {
    super(
      `Shadow fork blocked unmocked activity "${activityName}" (not marked allowInShadow: true)`,
      {
        code: "UNMOCKED_SHADOW_ACTIVITY",
        retryable: false,
        details: { activityName },
      },
    );
    this.activityName = activityName;
  }
}

export class NonDeterminismError extends ChronographError {
  readonly seq: number;
  readonly commandId: string;
  readonly expected: string;
  readonly actual: string;

  constructor(opts: { seq: number; commandId: string; expected: string; actual: string }) {
    super(
      `Replay divergence at seq=${opts.seq} (${opts.commandId}): expected ${opts.expected}, got ${opts.actual}`,
      {
        code: "NON_DETERMINISM",
        retryable: false,
        details: opts,
      },
    );
    this.seq = opts.seq;
    this.commandId = opts.commandId;
    this.expected = opts.expected;
    this.actual = opts.actual;
  }
}

export class ActivityTimeoutError extends ChronographError {
  readonly activityName: string;
  readonly timeoutMs: number;

  constructor(activityName: string, timeoutMs: number) {
    super(`Activity "${activityName}" exceeded execution timeout of ${timeoutMs}ms`, {
      code: "ACTIVITY_TIMEOUT",
      retryable: true,
      details: { activityName, timeoutMs },
    });
    this.activityName = activityName;
    this.timeoutMs = timeoutMs;
  }
}

export class PayloadTooLargeError extends ChronographError {
  readonly byteLength: number;
  readonly maxBytes: number;

  constructor(byteLength: number, maxBytes: number) {
    super(`Serialized payload (${byteLength} bytes) exceeds maximum allowed ${maxBytes} bytes`, {
      code: "PAYLOAD_TOO_LARGE",
      retryable: false,
      details: { byteLength, maxBytes },
    });
    this.byteLength = byteLength;
    this.maxBytes = maxBytes;
  }
}

export class ForkValidationError extends ChronographError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, {
      code: "FORK_VALIDATION_ERROR",
      retryable: false,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class AdminValidationError extends ChronographError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, {
      code: "ADMIN_VALIDATION_ERROR",
      retryable: false,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export function toSerializedErrorEnvelope(
  err: unknown,
  defaultCode = "WORKFLOW_ERROR",
  defaultRetryable = false,
): { envelope: SerializedErrorEnvelope; retryable: boolean } {
  if (err instanceof ChronographError) {
    return { envelope: err.toEnvelope(), retryable: err.retryable };
  }
  if (err instanceof Error) {
    return {
      envelope: {
        name: err.name,
        message: err.message,
        code: defaultCode,
        retryable: defaultRetryable,
        ...(err.stack !== undefined ? { stack: err.stack } : {}),
      },
      retryable: defaultRetryable,
    };
  }
  return {
    envelope: {
      name: "Error",
      message: String(err),
      code: defaultCode,
      retryable: defaultRetryable,
    },
    retryable: defaultRetryable,
  };
}
