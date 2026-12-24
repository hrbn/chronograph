import { defaultPayloadCodec, isEncodedPayload, type WorkflowEvent } from "@hrbn/chronograph-protocol";

export function decodeEncodedValue(value: unknown): unknown {
  if (!isEncodedPayload(value)) return value;
  try {
    return defaultPayloadCodec.decode(value);
  } catch {
    return value.data;
  }
}

export function decodeEventPayload(payload: WorkflowEvent["payload"] | unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const out: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  for (const key of ["input", "output", "payload", "nextInput"]) {
    if (key in out && isEncodedPayload(out[key])) {
      out[key] = decodeEncodedValue(out[key]);
    }
  }
  return out;
}

export function safeJsonStringify(value: unknown, space = 2): string {
  return JSON.stringify(
    value,
    (_key, v: unknown) => {
      if (typeof v === "bigint") return `${v.toString()}n`;
      if (v instanceof Map) return Object.fromEntries(v.entries());
      if (v instanceof Set) return [...v.values()];
      if (v instanceof Error) {
        return { name: v.name, message: v.message };
      }
      return v;
    },
    space,
  );
}
