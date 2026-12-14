import { defineWorkflow } from "@hrbn/chronograph-sdk";
import { z } from "zod";
import {
  disburseFundsActivity,
  fetchInvoiceActivity,
  verifySanctionsActivity,
} from "../activities/payout.activities.js";

const APPROVAL_THRESHOLD_CENTS = 100_000;

export const VendorPayoutInputSchema = z.object({
  invoiceId: z.string().min(1),
  vendorId: z.string().min(1),
  amountCents: z.number().int().positive(),
  iban: z.string().min(1),
  requirePasskey: z.boolean().optional(),
  simulateDelayMs: z.number().int().min(0).max(30_000).optional(),
  settleDelayMs: z.number().int().min(0).max(30_000).optional(),
});

export type VendorPayoutInput = z.infer<typeof VendorPayoutInputSchema>;

export const vendorPayoutWorkflow = defineWorkflow({
  name: "vendor-payout",
  queue: "payments",
  input: VendorPayoutInputSchema,
  async run(ctx, input) {
    const startedAt = await ctx.now();

    // Parallel branch verification using deterministic ctx.all
    const { invoice, sanctions } = await ctx.all({
      invoice: (branchCtx) =>
        branchCtx.activity(fetchInvoiceActivity, {
          invoiceId: input.invoiceId,
          vendorId: input.vendorId,
          amountCents: input.amountCents,
          iban: input.iban,
          ...(input.simulateDelayMs !== undefined ? { simulateDelayMs: input.simulateDelayMs } : {}),
        }),
      sanctions: (branchCtx) =>
        branchCtx.activity(verifySanctionsActivity, {
          vendorId: input.vendorId,
          ...(input.simulateDelayMs !== undefined ? { simulateDelayMs: input.simulateDelayMs } : {}),
        }),
    });

    if (sanctions.flagged) {
      return {
        status: "BLOCKED_SANCTIONS" as const,
        invoiceId: invoice.invoiceId,
        screeningRef: sanctions.screeningRef,
        startedAt: startedAt.toISOString(),
      };
    }

    let approvedBy: string | null = null;
    if (invoice.amountCents >= APPROVAL_THRESHOLD_CENTS) {
      const approval = await ctx.waitForApproval("finance-payout-approval", {
        requiredRole: "finance_approver",
        requirePasskey: input.requirePasskey ?? true,
        timeout: "72h",
        payload: {
          invoiceId: invoice.invoiceId,
          vendorId: invoice.vendorId,
          amountCents: invoice.amountCents,
          iban: invoice.iban,
        },
      });
      if (approval.decision !== "APPROVED") {
        return {
          status: "REJECTED" as const,
          invoiceId: invoice.invoiceId,
          actorId: approval.actorId,
          reason: approval.reason,
          startedAt: startedAt.toISOString(),
        };
      }
      approvedBy = approval.actorId;
    }

    if (input.settleDelayMs && input.settleDelayMs > 0) {
      await ctx.sleep("settlement-window", input.settleDelayMs);
    }

    const transfer = await ctx.activity(disburseFundsActivity, {
      invoiceId: invoice.invoiceId,
      vendorId: invoice.vendorId,
      amountCents: invoice.amountCents,
      iban: invoice.iban,
      ...(input.simulateDelayMs !== undefined ? { simulateDelayMs: input.simulateDelayMs } : {}),
    });

    return {
      status: "DISBURSED" as const,
      invoiceId: invoice.invoiceId,
      transferId: transfer.transferId,
      settledAmountCents: transfer.settledAmountCents,
      approvedBy,
      startedAt: startedAt.toISOString(),
    };
  },
});
