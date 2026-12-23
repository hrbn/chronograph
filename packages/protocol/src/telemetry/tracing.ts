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
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-grpc";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import type { TraceContext } from "../events.js";

export function initOtelSdk(serviceName: string): { shutdown: () => Promise<void> } {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    return { shutdown: async () => {} };
  }
  const exporter = new OTLPTraceExporter({ url: endpoint });
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: serviceName }),
    traceExporter: exporter,
  });
  sdk.start();
  return {
    shutdown: () => sdk.shutdown().catch(() => {}),
  };
}

export function getTracer(name = "chronograph"): Tracer {
  return trace.getTracer(name);
}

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
