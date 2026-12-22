import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { lookupTenantWebhook, withTenantTx } from "@chronograph/db";
import { coerceEncodedPayload } from "@chronograph/protocol";
import {
  getTracer,
  injectTraceContext,
  withLinkedSpan,
  type ChronographMetrics,
} from "@chronograph/protocol/telemetry";
import type { RedisCoordinator } from "../services/redis.js";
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
  redis?: RedisCoordinator;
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
    }>("/v1/webhooks/:tenantSlug/signals/:workflowId", async (req, reply) => {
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

      if (deps.redis) {
        const rl = await deps.redis.checkRateLimit(
          `webhook:${tenant.tenantId}`,
          deps.rateLimitPerMin ?? 60,
          60_000,
        );
        if (!rl.allowed) {
          return reply.code(429).send({ error: "Webhook rate limit exceeded" });
        }
      }

      const rawBody = req.body?.rawBody ?? "";
      if (!verifyHmacSignature(tenant.webhookSecret, tsHeader, rawBody, sigHeader)) {
        deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBHOOK_INVALID_SIGNATURE" });
        return reply.code(401).send({ error: "Invalid webhook HMAC signature" });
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

      const encodedPayload = coerceEncodedPayload(payload);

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
          const sigRes = await deps.apiPool.query<{ signal_id: string; duplicated: boolean }>(
            "SELECT signal_id::text, duplicated FROM chronograph.signal_run_v1($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)",
            [
              tenant.tenantId,
              namespace,
              req.params.workflowId,
              signalName,
              idempotencyKey,
              JSON.stringify(encodedPayload),
              traceCtx ? JSON.stringify(traceCtx) : null,
            ],
          );
          const row = sigRes.rows[0]!;
          let runInfo: { id: string; queue_name: string } | undefined;
          if (!row.duplicated) {
            runInfo = await withTenantTx(deps.apiPool, tenant.tenantId, async (c) => {
              const queueRes = await c.query<{ id: string; queue_name: string }>(
                `SELECT id, queue_name FROM chronograph.workflow_runs
                 WHERE tenant_id = $1 AND namespace = $2 AND workflow_id = $3
                   AND status IN ('RUNNING', 'SUSPENDED') AND is_shadow = false
                 LIMIT 1`,
                [tenant.tenantId, namespace, req.params.workflowId],
              );
              return queueRes.rows[0];
            });
          }
          return { signalId: row.signal_id, duplicated: row.duplicated, targetRun: runInfo };
        },
      );

      if (!duplicated && targetRun) {
        deps.wakeupBus.publish([
          {
            tenantId: tenant.tenantId,
            queueName: targetRun.queue_name,
            queueMode: "live",
            taskType: "WORKFLOW_TURN",
            runId: targetRun.id,
          },
        ]);
        deps.wakeupBus.publishRunEvent(targetRun.id, 0);
      }

      return reply.code(202).send({
        signalId,
        duplicated,
      });
    });
  });
}
