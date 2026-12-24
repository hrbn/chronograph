import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ActivityFailureError,
  ActivityTimeoutError,
  ApprovalExpiredError,
  buildApprovalChallenge,
  bytesToHex,
  canonicalJsonDigest,
  coerceEncodedPayload,
  createPayloadCodec,
  defaultPayloadCodec,
  ForkValidationError,
  isEncodedPayload,
  MAX_PAYLOAD_UTF8_BYTES,
  NonDeterminismError,
  NonRetryableError,
  PayloadTooLargeError,
  SignalTimeoutError,
  UnmockedShadowActivityError,
} from "../src/index.js";
import { createChronographMetrics } from "../src/telemetry/index.js";

describe("@hrbn/chronograph-protocol codec & telemetry", () => {
  it("round-trips Date, BigInt, Map, Set, and all typed error classes", () => {
    const complex = {
      at: new Date("2026-12-22T00:00:00.000Z"),
      cents: 500_000n,
      tags: new Set(["finance", "high-value"]),
      meta: new Map([["currency", "USD"]]),
      errors: [
        new NonRetryableError("rejected", { reason: "limit" }),
        new ActivityFailureError("stripe 500", { activityName: "disburse-funds", attempt: 3 }),
        new ApprovalExpiredError("cfo-signoff"),
        new SignalTimeoutError("bank-webhook"),
        new UnmockedShadowActivityError("disburse-funds"),
        new NonDeterminismError({ seq: 4, commandId: "root/act:1:x", expected: "a", actual: "b" }),
        new ActivityTimeoutError("disburse-funds", 5_000),
        new PayloadTooLargeError(300_000, 262_144),
        new ForkValidationError("bad fork point", { seq: 3 }),
      ],
    };

    const encoded = defaultPayloadCodec.encode(complex);
    expect(encoded.v).toBe(1);
    expect(encoded.encoding).toBe("superjson");

    const decoded = defaultPayloadCodec.decode<typeof complex>(encoded);
    expect(decoded.at).toEqual(complex.at);
    expect(decoded.cents).toBe(500_000n);
    expect(decoded.tags).toEqual(complex.tags);
    expect(decoded.meta).toEqual(complex.meta);
    expect(decoded.errors[0]).toBeInstanceOf(NonRetryableError);
    expect((decoded.errors[0] as NonRetryableError).details).toEqual({ reason: "limit" });
    expect(decoded.errors[1]).toBeInstanceOf(ActivityFailureError);
    expect((decoded.errors[1] as ActivityFailureError).attempt).toBe(3);
    expect(decoded.errors[2]).toBeInstanceOf(ApprovalExpiredError);
    expect(decoded.errors[3]).toBeInstanceOf(SignalTimeoutError);
    expect(decoded.errors[4]).toBeInstanceOf(UnmockedShadowActivityError);
    expect(decoded.errors[5]).toBeInstanceOf(NonDeterminismError);
    expect(decoded.errors[6]).toBeInstanceOf(ActivityTimeoutError);
    expect((decoded.errors[6] as ActivityTimeoutError).timeoutMs).toBe(5_000);
    expect(decoded.errors[7]).toBeInstanceOf(PayloadTooLargeError);
    expect((decoded.errors[7] as PayloadTooLargeError).byteLength).toBe(300_000);
    expect((decoded.errors[7] as PayloadTooLargeError).maxBytes).toBe(262_144);
    expect(decoded.errors[8]).toBeInstanceOf(ForkValidationError);
    expect((decoded.errors[8] as ForkValidationError).details).toEqual({ seq: 3 });
  });

  it("validates isEncodedPayload and enforces 256 KiB guardrail in coerceEncodedPayload", () => {
    expect(isEncodedPayload({ v: 1, encoding: "superjson", data: { ok: true } })).toBe(true);
    expect(isEncodedPayload({ v: 1, encoding: "superjson", data: 1, meta: { values: {} } })).toBe(true);
    expect(isEncodedPayload({ v: 1, encoding: "superjson", data: 1, meta: "bad" })).toBe(false);
    expect(isEncodedPayload({ v: 1, encoding: "superjson", data: 1, meta: [] })).toBe(false);
    expect(isEncodedPayload({ v: 2, encoding: "superjson", data: 1 })).toBe(false);
    expect(isEncodedPayload(null)).toBe(false);

    // Raw value is encoded; valid pre-encoded envelope is normalized (extra keys stripped)
    const fromRaw = coerceEncodedPayload({ hello: "world" });
    expect(fromRaw).toEqual(defaultPayloadCodec.encode({ hello: "world" }));

    const withExtra = { v: 1, encoding: "superjson", data: { k: 1 }, extraField: "drop-me" };
    const normalized = coerceEncodedPayload(withExtra);
    expect(normalized).toEqual({ v: 1, encoding: "superjson", data: { k: 1 } });
    expect("extraField" in normalized).toBe(false);

    // Pre-encoded oversized envelope MUST throw PayloadTooLargeError
    const oversizedEnvelope = {
      v: 1,
      encoding: "superjson" as const,
      data: "x".repeat(MAX_PAYLOAD_UTF8_BYTES),
    };
    expect(() => coerceEncodedPayload(oversizedEnvelope)).toThrow(PayloadTooLargeError);
    expect(() => coerceEncodedPayload({ v: 1, encoding: "superjson", data: "x".repeat(200) }, 64)).toThrow(
      PayloadTooLargeError,
    );
  });

  it("matches node:crypto SHA-256 across single-block, 56-byte boundary, and multi-block inputs", () => {
    const vectors: unknown[] = [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      { nested: "b".repeat(200), nums: [1, 2, 3] },
    ];
    for (const v of vectors) {
      const actual = bytesToHex(canonicalJsonDigest(v));
      const canonical =
        typeof v === "string"
          ? JSON.stringify(v)
          : '{"nested":"' + "b".repeat(200) + '","nums":[1,2,3]}';
      const expected = createHash("sha256").update(canonical, "utf8").digest("hex");
      expect(actual).toBe(expected);
    }

    const challengeInput = {
      nonce: "n-1",
      approvalId: "00000000-0000-4000-8000-000000000001",
      runId: "00000000-0000-4000-8000-000000000002",
      scheduledSeq: 7,
      decision: "APPROVED" as const,
      payloadDigestHex: "deadbeef",
    };
    const expectedB64Url = createHash("sha256")
      .update("n-1:00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002:7:APPROVED:deadbeef")
      .digest("base64url");
    expect(buildApprovalChallenge(challengeInput)).toBe(expectedB64Url);
  });

  it("enforces the 256 KiB UTF-8 payload guardrail", () => {
    const codec = createPayloadCodec(MAX_PAYLOAD_UTF8_BYTES);
    const oversized = "a".repeat(MAX_PAYLOAD_UTF8_BYTES);
    expect(() => codec.encode({ data: oversized })).toThrow(PayloadTooLargeError);
  });

  it("produces deterministic RFC 8785 canonical digests and decision-bound WebAuthn challenges", () => {
    const d1 = canonicalJsonDigest({ b: 2, a: { y: true, x: "hi" } });
    const d2 = canonicalJsonDigest({ a: { x: "hi", y: true }, b: 2 });
    expect(bytesToHex(d1)).toBe(bytesToHex(d2));

    const base = {
      nonce: "nonce-123",
      approvalId: "00000000-0000-4000-8000-000000000001",
      runId: "00000000-0000-4000-8000-000000000002",
      scheduledSeq: 5,
      payloadDigestHex: bytesToHex(d1),
    };
    const approved = buildApprovalChallenge({ ...base, decision: "APPROVED" });
    const rejected = buildApprovalChallenge({ ...base, decision: "REJECTED" });
    expect(approved).not.toBe(rejected);
    expect(approved).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("registers all Prometheus metrics including replay_duration_seconds{phase}", async () => {
    const metrics = createChronographMetrics();
    metrics.replayDurationSeconds.observe({ phase: "db_fetch" }, 0.012);
    metrics.replayDurationSeconds.observe({ phase: "js_replay" }, 0.003);
    metrics.taskQueueDeadTuples.set(42);
    const text = await metrics.registry.metrics();
    expect(text).toContain('chronograph_replay_duration_seconds_count{phase="db_fetch"} 1');
    expect(text).toContain("chronograph_task_queue_dead_tuples 42");
  });
});
