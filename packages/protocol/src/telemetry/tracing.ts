import {
  context,
  propagation,
  trace,
  SpanKind,
  SpanStatusCode,
  type Link,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import type { TraceContext } from "../events.js";

export function injectTraceContext(): TraceContext | null {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  if (!carrier.traceparent) return null;
  return {
    traceparent: carrier.traceparent,
    ...(carrier.tracestate !== undefined ? { tracestate: carrier.tracestate } : {}),
  };
}

export function extractSpanLink(traceContext: TraceContext | null | undefined): Link | null {
  if (!traceContext?.traceparent) return null;
  const carrier: Record<string, string> = { traceparent: traceContext.traceparent };
  if (traceContext.tracestate) carrier.tracestate = traceContext.tracestate;
  const extracted = propagation.extract(context.active(), carrier);
  const spanContext = trace.getSpanContext(extracted);
  if (!spanContext) return null;
  return { context: spanContext };
}

export async function withLinkedSpan<T>(
  tracer: Tracer,
  name: string,
  opts: {
    kind?: SpanKind;
    links?: Array<TraceContext | null | undefined>;
    attributes?: Record<string, string | number | boolean>;
  },
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const links: Link[] = [];
  for (const tc of opts.links ?? []) {
    const link = extractSpanLink(tc);
    if (link) links.push(link);
  }
  return tracer.startActiveSpan(
    name,
    {
      kind: opts.kind ?? SpanKind.INTERNAL,
      links,
      ...(opts.attributes !== undefined ? { attributes: opts.attributes } : {}),
    },
    async (span) => {
      try {
        const result = await fn(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (err) {
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}
