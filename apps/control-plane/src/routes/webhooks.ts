import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { lookupTenantWebhook } from "@chronograph/db";
import { defaultPayloadCodec, EncodedPayloadSchema } from "@chronograph/protocol";
import type { ChronographMetrics } from "@chronograph/protocol/telemetry";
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

      const encodedPayload = EncodedPayloadSchema.safeParse(payload).success
        ? payload
        : defaultPayloadCodec.encode(payload);

      const sigRes = await deps.apiPool.query<{ signal_id: string; duplicated: boolean }>(
        "SELECT signal_id::text, duplicated FROM chronograph.signal_run_v1($1, $2, $3, $4, $5, $6::jsonb, NULL)",
        [
          tenant.tenantId,
          namespace,
          req.params.workflowId,
          signalName,
          idempotencyKey,
          JSON.stringify(encodedPayload),
        ],
      );
      const row = sigRes.rows[0]!;

      // Best-effort wakeup for default & payments queues; signal sweeper guarantees delivery for any queue
      if (!row.duplicated) {
        const queueRes = await deps.apiPool
          .query<{ queue_name: string }>(
            `SELECT queue_name FROM chronograph.workflow_runs
             WHERE tenant_id = $1 AND namespace = $2 AND workflow_id = $3
               AND status IN ('RUNNING', 'SUSPENDED') AND is_shadow = false
             LIMIT 1`,
            [tenant.tenantId, namespace, req.params.workflowId],
          )
          .catch(() => ({ rows: [] as Array<{ queue_name: string }> }));
        const queueName = queueRes.rows[0]?.queue_name;
        if (queueName) {
          deps.wakeupBus.publish([
            {
              tenantId: tenant.tenantId,
              queueName,
              queueMode: "live",
              taskType: "WORKFLOW_TURN",
            },
          ]);
        }
      }

      return reply.code(202).send({
        signalId: row.signal_id,
        duplicated: row.duplicated,
      });
    });
  });
}
