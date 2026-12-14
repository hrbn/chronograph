import { NonRetryableError } from "@hrbn/chronograph-protocol";
import { defineActivity } from "@hrbn/chronograph-sdk";
import { z } from "zod";

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export const fetchInvoiceActivity = defineActivity({
  name: "fetch-invoice",
  allowInShadow: true,
  retry: { maxAttempts: 5 },
  timeoutMs: 15_000,
  input: z.object({
    invoiceId: z.string().min(1),
    vendorId: z.string().min(1),
    amountCents: z.number().int().positive(),
    iban: z.string().min(1),
    simulateDelayMs: z.number().int().min(0).max(30_000).optional(),
  }),
  output: z.object({
    invoiceId: z.string(),
    vendorId: z.string(),
    amountCents: z.number().int().positive(),
    iban: z.string(),
    currency: z.string(),
  }),
  async run(ctx, input) {
    if (input.simulateDelayMs) {
      await abortableDelay(input.simulateDelayMs, ctx.signal);
    }
    await ctx.heartbeat({ step: "fetched-invoice", invoiceId: input.invoiceId });
    return {
      invoiceId: input.invoiceId,
      vendorId: input.vendorId,
      amountCents: input.amountCents,
      iban: input.iban,
      currency: "USD",
    };
  },
});

export const verifySanctionsActivity = defineActivity({
  name: "verify-sanctions",
  allowInShadow: true,
  retry: { maxAttempts: 5 },
  timeoutMs: 15_000,
  input: z.object({
    vendorId: z.string().min(1),
    simulateDelayMs: z.number().int().min(0).max(30_000).optional(),
  }),
  output: z.object({
    vendorId: z.string(),
    flagged: z.boolean(),
    screeningRef: z.string(),
  }),
  async run(ctx, input) {
    if (input.simulateDelayMs) {
      await abortableDelay(input.simulateDelayMs, ctx.signal);
    }
    const flagged = input.vendorId.toLowerCase().startsWith("sanctioned-");
    return {
      vendorId: input.vendorId,
      flagged,
      screeningRef: `scr-${ctx.idempotencyKey}`,
    };
  },
});

export const disburseFundsActivity = defineActivity({
  name: "disburse-funds",
  allowInShadow: false,
  retry: { maxAttempts: 5 },
  timeoutMs: 15_000,
  input: z.object({
    invoiceId: z.string().min(1),
    vendorId: z.string().min(1),
    amountCents: z.number().int().positive(),
    iban: z.string().min(1),
    simulateDelayMs: z.number().int().min(0).max(30_000).optional(),
  }),
  output: z.object({
    transferId: z.string(),
    idempotencyKey: z.string(),
    settledAmountCents: z.number().int().positive(),
  }),
  async run(ctx, input) {
    if (input.simulateDelayMs) {
      await abortableDelay(input.simulateDelayMs, ctx.signal);
    }
    // Malformed IBAN triggers deterministic step-4 failure for time-travel Fork-from-Step-3 demos
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(input.iban)) {
      throw new NonRetryableError(`Upstream banking rail rejected malformed IBAN "${input.iban}"`, {
        iban: input.iban,
        invoiceId: input.invoiceId,
      });
    }
    await ctx.heartbeat({ step: "disbursed", idempotencyKey: ctx.idempotencyKey });
    return {
      transferId: `tx-${input.invoiceId}-${ctx.scheduledSeq}`,
      idempotencyKey: ctx.idempotencyKey,
      settledAmountCents: input.amountCents,
    };
  },
});

export const payoutActivities = [
  fetchInvoiceActivity,
  verifySanctionsActivity,
  disburseFundsActivity,
];
