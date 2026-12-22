import canonicalizeImport from "canonicalize";
import SuperJSON from "superjson";
import {
  ActivityFailureError,
  ActivityTimeoutError,
  ApprovalExpiredError,
  ForkValidationError,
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

const textEncoder = new TextEncoder();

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

superjson.registerCustom<ActivityTimeoutError, { activityName: string; timeoutMs: number }>(
  {
    isApplicable: (v): v is ActivityTimeoutError => v instanceof ActivityTimeoutError,
    serialize: (v) => ({ activityName: v.activityName, timeoutMs: v.timeoutMs }),
    deserialize: (d) => new ActivityTimeoutError(d.activityName, d.timeoutMs),
  },
  "chronograph:ActivityTimeoutError",
);

superjson.registerCustom<PayloadTooLargeError, { byteLength: number; maxBytes: number }>(
  {
    isApplicable: (v): v is PayloadTooLargeError => v instanceof PayloadTooLargeError,
    serialize: (v) => ({ byteLength: v.byteLength, maxBytes: v.maxBytes }),
    deserialize: (d) => new PayloadTooLargeError(d.byteLength, d.maxBytes),
  },
  "chronograph:PayloadTooLargeError",
);

superjson.registerCustom<ForkValidationError, { message: string; detailsJson?: string }>(
  {
    isApplicable: (v): v is ForkValidationError => v instanceof ForkValidationError,
    serialize: (v) => ({
      message: v.message,
      ...(v.details !== undefined ? { detailsJson: JSON.stringify(v.details) } : {}),
    }),
    deserialize: (d) =>
      new ForkValidationError(
        d.message,
        d.detailsJson !== undefined ? (JSON.parse(d.detailsJson) as Record<string, unknown>) : undefined,
      ),
  },
  "chronograph:ForkValidationError",
);

export function jsonUtf8ByteLength(value: unknown): number {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}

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
      const utf8Bytes = textEncoder.encode(JSON.stringify(envelope)).byteLength;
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

export function isEncodedPayload(value: unknown): value is EncodedPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (rec.v !== 1 || rec.encoding !== "superjson" || !("data" in rec)) {
    return false;
  }
  if (
    rec.meta !== undefined &&
    (typeof rec.meta !== "object" || rec.meta === null || Array.isArray(rec.meta))
  ) {
    return false;
  }
  return true;
}

export function coerceEncodedPayload(
  value: unknown,
  maxUtf8Bytes = MAX_PAYLOAD_UTF8_BYTES,
): EncodedPayload {
  if (isEncodedPayload(value)) {
    const normalized: EncodedPayload = {
      v: 1,
      encoding: "superjson",
      data: value.data,
      ...(value.meta !== undefined ? { meta: value.meta } : {}),
    };
    const utf8Bytes = textEncoder.encode(JSON.stringify(normalized)).byteLength;
    if (utf8Bytes > maxUtf8Bytes) {
      throw new PayloadTooLargeError(utf8Bytes, maxUtf8Bytes);
    }
    return normalized;
  }
  return maxUtf8Bytes === MAX_PAYLOAD_UTF8_BYTES
    ? defaultPayloadCodec.encode(value)
    : createPayloadCodec(maxUtf8Bytes).encode(value);
}

// Browser-safe FIPS 180-4 SHA-256 (synchronous, zero Node.js builtins)
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    out += BASE64URL_ALPHABET[b0 >>> 2]!;
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >>> 4)]!;
    if (has1) out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >>> 6)]!;
    if (has2) out += BASE64URL_ALPHABET[b2 & 0x3f]!;
  }
  return out;
}

export function canonicalJsonDigest(payload: unknown): Uint8Array {
  // canonicalize expects JSON-safe values per RFC 8785 (JCS)
  const canonical = canonicalizeFn(payload);
  if (typeof canonical !== "string") {
    throw new NonRetryableError(
      "Approval payload cannot be canonicalized under RFC 8785 (must be JSON-serializable)",
    );
  }
  return sha256(textEncoder.encode(canonical));
}

export function canonicalJsonDigestHex(payload: unknown): string {
  return bytesToHex(canonicalJsonDigest(payload));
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
  return bytesToBase64Url(sha256(textEncoder.encode(preimage)));
}
