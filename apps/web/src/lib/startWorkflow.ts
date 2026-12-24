import type { StartRunPayload } from "../api/client";

export type { StartRunPayload };

export interface StartWorkflowDraft {
  workflowName: string;
  queueName: string;
  workflowId: string;
  namespace: string;
  idempotencyKey: string;
  inputJson: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export const INITIAL_START_WORKFLOW_DRAFT: StartWorkflowDraft = {
  workflowName: "",
  queueName: "default",
  workflowId: "",
  namespace: "default",
  idempotencyKey: "",
  inputJson: "{}",
};

/**
 * Scans syntactically valid JSON text for numeric literals that cannot survive a JavaScript
 * `JSON.parse` -> `JSON.stringify` round-trip safely: IEEE-754 overflows (`Infinity`), non-zero
 * underflows to `0`, and integer values outside `Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER`.
 * Standard finite IEEE-754 decimals (such as `0.1` or `19.99`) are deliberately allowed.
 */
function findUnsafeJsonNumber(raw: string): string | null {
  let i = 0;
  const n = raw.length;
  while (i < n) {
    const ch = raw[i]!;
    if (ch === '"') {
      i += 1;
      while (i < n) {
        const c = raw[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        i += 1;
        if (c === '"') break;
      }
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const start = i;
      while (i < n && /[-+0-9.eE]/.test(raw[i]!)) {
        i += 1;
      }
      const token = raw.slice(start, i);
      const num = Number(token);
      if (!Number.isFinite(num)) {
        return token;
      }
      const mantissa = token.split(/[eE]/)[0] ?? token;
      if (num === 0 && /[1-9]/.test(mantissa)) {
        return token;
      }
      if (Math.trunc(num) === num && !Number.isSafeInteger(num)) {
        return token;
      }
      continue;
    }
    i += 1;
  }
  return null;
}

export function parseWorkflowInputJson(raw: string): ValidationResult<unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Input JSON is required (use {} for empty input)." };
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    const unsafeNumber = findUnsafeJsonNumber(trimmed);
    if (unsafeNumber !== null) {
      return {
        ok: false,
        error: `JSON number "${unsafeNumber}" cannot be represented safely in JavaScript; encode it as a string instead.`,
      };
    }
    return { ok: true, value };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? `Invalid JSON: ${err.message}` : "Invalid JSON input.",
    };
  }
}

export function formatWorkflowInputJson(raw: string): ValidationResult<string> {
  const parsed = parseWorkflowInputJson(raw);
  if (!parsed.ok) return parsed;
  return { ok: true, value: JSON.stringify(parsed.value, null, 2) };
}

export function buildStartRunPayload(
  draft: StartWorkflowDraft,
  parsedInput: ValidationResult<unknown> = parseWorkflowInputJson(draft.inputJson),
): ValidationResult<StartRunPayload> {
  const workflowName = draft.workflowName.trim();
  if (!workflowName) {
    return { ok: false, error: "Workflow name is required." };
  }
  const queueName = draft.queueName.trim();
  if (!queueName) {
    return { ok: false, error: "Queue name is required." };
  }
  if (!parsedInput.ok) {
    return parsedInput;
  }

  const workflowId = draft.workflowId.trim();
  const namespace = draft.namespace.trim();
  const idempotencyKey = draft.idempotencyKey.trim();

  return {
    ok: true,
    value: {
      workflowName,
      queueName,
      ...(workflowId ? { workflowId } : {}),
      ...(namespace ? { namespace } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      input: parsedInput.value,
    },
  };
}

export type DemoWorkflowPresetId = "passkey-payout" | "step4-failure";

interface DemoPresetSpec {
  idPrefix: string;
  invoicePrefix: string;
  vendorId: string;
  amountCents: number;
  iban: string;
}

const DEMO_WORKFLOW_PRESETS: Record<DemoWorkflowPresetId, DemoPresetSpec> = {
  "passkey-payout": {
    idPrefix: "payout-ok",
    invoicePrefix: "inv-ok",
    vendorId: "vendor-acme",
    amountCents: 150_000,
    iban: "DE89370400440532013000",
  },
  "step4-failure": {
    idPrefix: "payout-bad",
    invoicePrefix: "inv-bad",
    vendorId: "vendor-globex",
    amountCents: 50_000,
    iban: "MALFORMED-IBAN",
  },
};

function generateDemoPresetId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createDemoPresetDraft(
  preset: DemoWorkflowPresetId,
  uniqueId = generateDemoPresetId(),
): StartWorkflowDraft {
  const spec = DEMO_WORKFLOW_PRESETS[preset];
  const shortInvoiceSuffix = uniqueId.slice(0, 8);
  return {
    workflowName: "vendor-payout",
    queueName: "payments",
    workflowId: `${spec.idPrefix}-${uniqueId}`,
    namespace: "default",
    idempotencyKey: "",
    inputJson: JSON.stringify(
      {
        invoiceId: `${spec.invoicePrefix}-${shortInvoiceSuffix}`,
        vendorId: spec.vendorId,
        amountCents: spec.amountCents,
        iban: spec.iban,
        requirePasskey: true,
        simulateDelayMs: 200,
      },
      null,
      2,
    ),
  };
}
