import { describe, expect, it } from "vitest";
import {
  buildStartRunPayload,
  createDemoPresetDraft,
  formatWorkflowInputJson,
  INITIAL_START_WORKFLOW_DRAFT,
  parseWorkflowInputJson,
} from "../src/lib/startWorkflow";

describe("startWorkflow validation, payload building, and demo presets", () => {
  it("validates and formats arbitrary JSON workflow input before submit", () => {
    expect(parseWorkflowInputJson("{}")).toEqual({ ok: true, value: {} });
    expect(parseWorkflowInputJson('{"orderId": 42, "items": ["a"]}')).toEqual({
      ok: true,
      value: { orderId: 42, items: ["a"] },
    });
    expect(parseWorkflowInputJson("  ")).toMatchObject({ ok: false });
    expect(parseWorkflowInputJson("{invalid")).toMatchObject({ ok: false });

    expect(formatWorkflowInputJson('{"a":1,"b":[2,3]}')).toEqual({
      ok: true,
      value: '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}',
    });
    expect(formatWorkflowInputJson("{bad")).toMatchObject({ ok: false });

    // Rejects numbers that lose precision or overflow/underflow in JavaScript JSON round-trips
    for (const unsafeJson of [
      '{"orderId": 9007199254740993}',
      '{"orderId": -9007199254740993}',
      '{"orderId": 9007199254740992}',
      '{"huge": 1e400}',
      '{"negHuge": -1e400}',
      '{"tiny": 1e-400}',
    ]) {
      expect(parseWorkflowInputJson(unsafeJson).ok).toBe(false);
      expect(formatWorkflowInputJson(unsafeJson).ok).toBe(false);
    }

    // Allows safe integers, standard decimals, zeros, and string-encoded large IDs (including escaped quotes)
    expect(
      parseWorkflowInputJson(
        '{"maxSafe": 9007199254740991, "price": 19.99, "zero": 0, "bigId": "9007199254740993", "quoted": "\\"1e400\\""}',
      ),
    ).toEqual({
      ok: true,
      value: {
        maxSafe: 9007199254740991,
        price: 19.99,
        zero: 0,
        bigId: "9007199254740993",
        quoted: '"1e400"',
      },
    });
  });

  it("builds generic start-run payloads and omits blank optional fields", () => {
    expect(buildStartRunPayload(INITIAL_START_WORKFLOW_DRAFT)).toMatchObject({
      ok: false,
      error: "Workflow name is required.",
    });
    expect(
      buildStartRunPayload({
        ...INITIAL_START_WORKFLOW_DRAFT,
        workflowName: "order-fulfillment",
        queueName: "   ",
      }),
    ).toMatchObject({ ok: false, error: "Queue name is required." });

    const minimal = buildStartRunPayload({
      workflowName: "  order-fulfillment  ",
      queueName: "  orders  ",
      workflowId: "  ",
      namespace: "  ",
      idempotencyKey: "",
      inputJson: '{"sku":"abc"}',
    });
    expect(minimal).toEqual({
      ok: true,
      value: {
        workflowName: "order-fulfillment",
        queueName: "orders",
        input: { sku: "abc" },
      },
    });

    const full = buildStartRunPayload({
      workflowName: "order-fulfillment",
      queueName: "orders",
      workflowId: "order-1001",
      namespace: "prod",
      idempotencyKey: "idem-1001",
      inputJson: '{"amount":99}',
    });
    expect(full).toEqual({
      ok: true,
      value: {
        workflowName: "order-fulfillment",
        queueName: "orders",
        workflowId: "order-1001",
        namespace: "prod",
        idempotencyKey: "idem-1001",
        input: { amount: 99 },
      },
    });
  });

  it("creates valid opt-in demo preset drafts with collision-resistant workflow IDs", () => {
    const passkeyDraft = createDemoPresetDraft("passkey-payout", "1234");
    const passkeyBuilt = buildStartRunPayload(passkeyDraft);
    expect(passkeyBuilt.ok).toBe(true);
    if (passkeyBuilt.ok) {
      expect(passkeyBuilt.value.workflowName).toBe("vendor-payout");
      expect(passkeyBuilt.value.queueName).toBe("payments");
      expect(passkeyBuilt.value.workflowId).toBe("payout-ok-1234");
      expect(passkeyBuilt.value.input).toMatchObject({
        invoiceId: "inv-ok-1234",
        amountCents: 150_000,
        iban: "DE89370400440532013000",
        requirePasskey: true,
      });
    }

    const failDraft = createDemoPresetDraft("step4-failure", "5678");
    const failBuilt = buildStartRunPayload(failDraft);
    expect(failBuilt.ok).toBe(true);
    if (failBuilt.ok) {
      expect(failBuilt.value.workflowName).toBe("vendor-payout");
      expect(failBuilt.value.queueName).toBe("payments");
      expect(failBuilt.value.workflowId).toBe("payout-bad-5678");
      expect(failBuilt.value.input).toMatchObject({
        invoiceId: "inv-bad-5678",
        amountCents: 50_000,
        iban: "MALFORMED-IBAN",
      });
    }

    const generatedIds = new Set(
      Array.from({ length: 20 }, () => createDemoPresetDraft("passkey-payout").workflowId),
    );
    expect(generatedIds.size).toBe(20);
  });
});
