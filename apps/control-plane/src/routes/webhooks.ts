import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import {
  findActiveLiveRunByWorkflowId,
  lookupTenantWebhook,
  signalWorkflowRun,
  withTenantTx,
} from "@hrbn/chronograph-db";
import { coerceEncodedPayload, PayloadTooLargeError } from "@hrbn/chronograph-protocol";
import {
  getTracer,
  injectTraceContext,
  withLinkedSpan,
  type ChronographMetrics,
} from "@hrbn/chronograph-protocol/telemetry";
import type { SlidingWindowRateLimiter } from "../services/rate-limit.js";
import type { WakeupBus } from "../services/wakeup.js";

const MAX_REPLAY_WINDOW_SECONDS = 300; // 5 minutes

const WebhookBodySchema = z.object({
  signalName: z.string().min(1),
  namespace: z.string().min(1).default("default"),
  idempotencyKey: z.string().min(1).optional(),
  payload: z.unknown(),
});

export interface WebhookRoutesDeps {
  apiPool: pg.Pool;
  wakeupBus: WakeupBus;
  metrics: ChronographMetrics;
  rateLimiter: SlidingWindowRateLimiter;
  rateLimitPerMin?: number;
  nowSeconds?: () => number;
}

export function computeWebhookSignature(secret: string, timestamp: string, rawBody: string): string {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `sha256=${digest}`;
}

function verifyHmacSignature(secret: string, timestamp: string, rawBody: string, headerValue: string): boolean {
  const expectedHex = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const normalized = headerValue.startsWith("sha256=") ? headerValue.slice("sha256=".length) : headerValue;
  if (!/^[0-9a-fA-F]{64}$/.test(normalized)) {
    return false;
  }
  const a = Buffer.from(expectedHex, "hex");
  const b = Buffer.from(normalized, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerWebhookRoutes(app: FastifyInstance, deps: WebhookRoutesDeps): void {
  const nowSec = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  // Encapsulated plugin so the raw-body JSON parser applies exclusively to /v1/webhooks/*
  app.register(async function webhookPlugin(scoped) {
    scoped.removeContentTypeParser("application/json");
    scoped.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_req, body, done) => {
        const rawBody = typeof body === "string" ? body : body.toString("utf8");
        try {
          const parsed: unknown = rawBody.length > 0 ? JSON.parse(rawBody) : {};
          done(null, { rawBody, parsed });
        } catch (err) {
          done(err as Error, undefined);
        }
      },
    );

    scoped.post<{
      Params: { tenantSlug: string; workflowId: string };
      Body: { rawBody: string; parsed: unknown };
    }>(
      "/v1/webhooks/:tenantSlug/signals/:workflowId",
      {
        config: {
          // Pre-auth IP rate limit protects DB lookups without allowing unauthenticated
          // callers to starve a victim tenant's quota by spraying unsigned requests.
          rateLimit: {
            max: Math.max((deps.rateLimitPerMin ?? 60) * 2, 120),
            timeWindow: 60_000,
            allowList: [],
            keyGenerator: (req) => `webhook:ip:${req.ip}`,
            errorResponseBuilder: (_req, ctx) => ({
              statusCode: ctx.statusCode,
              error: "Webhook rate limit exceeded",
            }),
          },
        },
      },
      async (req, reply) => {
      const tsHeader = req.headers["x-chronograph-timestamp"];
      const sigHeader = req.headers["x-chronograph-signature"];
      const idemHeader = req.headers["x-chronograph-idempotency-key"];

      if (typeof tsHeader !== "string" || typeof sigHeader !== "string") {
        deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBHOOK_MISSING_HEADERS" });
        return reply.code(401).send({ error: "Missing X-Chronograph-Timestamp or X-Chronograph-Signature header" });
      }

      if (!/^\d+$/.test(tsHeader)) {
        deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBHOOK_INVALID_TIMESTAMP" });
        return reply.code(401).send({ error: "Invalid X-Chronograph-Timestamp header" });
      }

      const ts = Number(tsHeader);
      if (Math.abs(nowSec() - ts) > MAX_REPLAY_WINDOW_SECONDS) {
        deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBHOOK_REPLAY_EXPIRED" });
        return reply.code(401).send({ error: "Webhook timestamp outside 5-minute replay window" });
      }

      const tenant = await lookupTenantWebhook(deps.apiPool, req.params.tenantSlug);
      if (!tenant) {
        deps.metrics.authFailuresTotal.inc({ status: "404", error_class: "WEBHOOK_UNKNOWN_TENANT" });
        return reply.code(404).send({ error: "Unknown tenant" });
      }
      if (!tenant.webhookSecret) {
        deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBHOOK_NO_SECRET" });
        return reply.code(401).send({ error: "Webhook secret is not configured for tenant" });
      }

      const rawBody = req.body?.rawBody ?? "";
      if (!verifyHmacSignature(tenant.webhookSecret, tsHeader, rawBody, sigHeader)) {
        deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBHOOK_INVALID_SIGNATURE" });
        return reply.code(401).send({ error: "Invalid webhook HMAC signature" });
      }

      // Authenticated per-tenant sliding-window rate limit enforced AFTER HMAC verification
      const tenantLimit = deps.rateLimitPerMin ?? 60;
      const rl = await deps.rateLimiter.increment(
        `webhook:tenant:${tenant.tenantId}`,
        60_000,
        tenantLimit,
      );
      if (rl.current > tenantLimit) {
        reply.header("retry-after", String(Math.ceil(rl.ttl / 1000)));
        return reply.code(429).send({
          statusCode: 429,
          error: "Webhook rate limit exceeded",
        });
      }

      const parsedBody = WebhookBodySchema.safeParse(req.body?.parsed);
      if (!parsedBody.success) {
        return reply.code(400).send({ error: "Invalid webhook body", issues: parsedBody.error.issues });
      }

      const { signalName, namespace, payload } = parsedBody.data;
      const idempotencyKey =
        (typeof idemHeader === "string" && idemHeader.length > 0 ? idemHeader : undefined) ??
        parsedBody.data.idempotencyKey ??
        createHash("sha256").update(`${tsHeader}.${rawBody}`).digest("hex");

      let encodedPayload;
      try {
        encodedPayload = coerceEncodedPayload(payload);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          return reply.code(413).send({ error: err.message, code: err.code });
        }
        throw err;
      }

      const { signalId, duplicated, targetRun } = await withLinkedSpan(
        getTracer("chronograph-control-plane"),
        "chronograph.webhook.signal",
        {
          attributes: {
            "chronograph.tenant_id": tenant.tenantId,
            "chronograph.workflow_id": req.params.workflowId,
            "chronograph.signal_name": signalName,
          },
        },
        async () => {
          const traceCtx = injectTraceContext();
          const sigRes = await signalWorkflowRun(deps.apiPool, {
            tenantId: tenant.tenantId,
            namespace,
            workflowId: req.params.workflowId,
            signalName,
            idempotencyKey,
            payload: encodedPayload,
            traceContext: traceCtx,
          });
          let runInfo: { id: string; queueName: string } | null = null;
          if (!sigRes.duplicated) {
            runInfo = await withTenantTx(deps.apiPool, tenant.tenantId, (c) =>
              findActiveLiveRunByWorkflowId(c, {
                tenantId: tenant.tenantId,
                namespace,
                workflowId: req.params.workflowId,
              }),
            );
          }
          return { signalId: sigRes.signalId, duplicated: sigRes.duplicated, targetRun: runInfo };
        },
      );

      if (!duplicated && targetRun) {
        deps.wakeupBus.notifyRunCommitted({
          tenantId: tenant.tenantId,
          runId: targetRun.id,
          wakeups: [
            {
              tenantId: tenant.tenantId,
              queueName: targetRun.queueName,
              queueMode: "live",
              taskType: "WORKFLOW_TURN",
              runId: targetRun.id,
            },
          ],
        });
      }

      return reply.code(202).send({
        signalId,
        duplicated,
      });
    });
  });
}
