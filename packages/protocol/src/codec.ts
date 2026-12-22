import { createHash } from "node:crypto";
import canonicalizeImport from "canonicalize";
import SuperJSON from "superjson";
import {
  ActivityFailureError,
  ApprovalExpiredError,
  NonDeterminismError,
  NonRetryableError,
  PayloadTooLargeError,
  SignalTimeoutError,
  UnmockedShadowActivityError,
} from "./errors.js";

const canonicalizeFn: (input: unknown) => string | undefined =
  typeof canonicalizeImport === "function"
    ? canonicalizeImport
    : (canonicalizeImport as unknown as { default: (input: unknown) => string | undefined }).default;

export const MAX_PAYLOAD_UTF8_BYTES = 262_144; // 256 KiB

export interface EncodedPayload {
  v: 1;
  encoding: "superjson";
  data: unknown;
  meta?: Record<string, unknown> | undefined;
}

export interface PayloadCodec {
  encode(value: unknown): EncodedPayload;
  decode<T = unknown>(encoded: EncodedPayload): T;
}

const superjson = new SuperJSON();

superjson.registerCustom<NonRetryableError, { message: string; detailsJson?: string }>(
  {
    isApplicable: (v): v is NonRetryableError => v instanceof NonRetryableError,
    serialize: (v) => ({
      message: v.message,
      ...(v.details !== undefined ? { detailsJson: JSON.stringify(v.details) } : {}),
    }),
    deserialize: (d) =>
      new NonRetryableError(
        d.message,
        d.detailsJson !== undefined ? (JSON.parse(d.detailsJson) as Record<string, unknown>) : undefined,
      ),
  },
  "chronograph:NonRetryableError",
);

superjson.registerCustom<
  ActivityFailureError,
  { message: string; activityName: string; attempt: number; retryable: boolean; detailsJson?: string }
>(
  {
    isApplicable: (v): v is ActivityFailureError => v instanceof ActivityFailureError,
    serialize: (v) => ({
      message: v.message,
      activityName: v.activityName,
      attempt: v.attempt,
      retryable: v.retryable,
      ...(v.details !== undefined ? { detailsJson: JSON.stringify(v.details) } : {}),
    }),
    deserialize: (d) =>
      new ActivityFailureError(d.message, {
        activityName: d.activityName,
        attempt: d.attempt,
        retryable: d.retryable,
        ...(d.detailsJson !== undefined
          ? { details: JSON.parse(d.detailsJson) as Record<string, unknown> }
          : {}),
      }),
  },
  "chronograph:ActivityFailureError",
);

superjson.registerCustom<ApprovalExpiredError, { approvalKey: string; message: string }>(
  {
    isApplicable: (v): v is ApprovalExpiredError => v instanceof ApprovalExpiredError,
    serialize: (v) => ({ approvalKey: v.approvalKey, message: v.message }),
    deserialize: (d) => new ApprovalExpiredError(d.approvalKey, d.message),
  },
  "chronograph:ApprovalExpiredError",
);

superjson.registerCustom<SignalTimeoutError, { signalName: string; message: string }>(
  {
    isApplicable: (v): v is SignalTimeoutError => v instanceof SignalTimeoutError,
    serialize: (v) => ({ signalName: v.signalName, message: v.message }),
    deserialize: (d) => new SignalTimeoutError(d.signalName, d.message),
  },
  "chronograph:SignalTimeoutError",
);

superjson.registerCustom<UnmockedShadowActivityError, { activityName: string }>(
  {
    isApplicable: (v): v is UnmockedShadowActivityError => v instanceof UnmockedShadowActivityError,
    serialize: (v) => ({ activityName: v.activityName }),
    deserialize: (d) => new UnmockedShadowActivityError(d.activityName),
  },
  "chronograph:UnmockedShadowActivityError",
);

superjson.registerCustom<
  NonDeterminismError,
  { seq: number; commandId: string; expected: string; actual: string }
>(
  {
    isApplicable: (v): v is NonDeterminismError => v instanceof NonDeterminismError,
    serialize: (v) => ({
      seq: v.seq,
      commandId: v.commandId,
      expected: v.expected,
      actual: v.actual,
    }),
    deserialize: (d) => new NonDeterminismError(d),
  },
  "chronograph:NonDeterminismError",
);

export function createPayloadCodec(maxUtf8Bytes = MAX_PAYLOAD_UTF8_BYTES): PayloadCodec {
  return {
    encode(value: unknown): EncodedPayload {
      const serialized = superjson.serialize(value);
      const envelope: EncodedPayload = {
        v: 1,
        encoding: "superjson",
        data: serialized.json,
        ...(serialized.meta !== undefined
          ? { meta: serialized.meta as Record<string, unknown> }
          : {}),
      };
      const utf8Bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
      if (utf8Bytes > maxUtf8Bytes) {
        throw new PayloadTooLargeError(utf8Bytes, maxUtf8Bytes);
      }
      return envelope;
    },

    decode<T = unknown>(encoded: EncodedPayload): T {
      if (encoded.v !== 1 || encoded.encoding !== "superjson") {
        throw new NonRetryableError(
          `Unsupported PayloadCodec envelope: v=${String(encoded.v)}, encoding=${String(encoded.encoding)}`,
        );
      }
      return superjson.deserialize<T>({
        json: encoded.data as Parameters<typeof superjson.deserialize>[0]["json"],
        ...(encoded.meta !== undefined
          ? { meta: encoded.meta as NonNullable<Parameters<typeof superjson.deserialize>[0]["meta"]> }
          : {}),
      });
    },
  };
}

export const defaultPayloadCodec = createPayloadCodec();

export function canonicalJsonDigest(payload: unknown): Buffer {
  // canonicalize expects JSON-safe values per RFC 8785 (JCS)
  const canonical = canonicalizeFn(payload);
  if (typeof canonical !== "string") {
    throw new NonRetryableError("Approval payload cannot be canonicalized under RFC 8785 (must be JSON-serializable)");
  }
  return createHash("sha256").update(canonical, "utf8").digest();
}

export interface ApprovalChallengeInput {
  nonce: string;
  approvalId: string;
  runId: string;
  scheduledSeq: number;
  decision: "APPROVED" | "REJECTED";
  payloadDigestHex: string;
}

export function buildApprovalChallenge(input: ApprovalChallengeInput): string {
  const preimage = [
    input.nonce,
    input.approvalId,
    input.runId,
    String(input.scheduledSeq),
    input.decision,
    input.payloadDigestHex,
  ].join(":");
  return createHash("sha256").update(preimage, "utf8").digest("base64url");
}
