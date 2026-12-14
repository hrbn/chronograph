import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { getWorkflowRun, listRunEvents, withTenantTx } from "@hrbn/chronograph-db";
import { isUuid } from "@hrbn/chronograph-protocol";
import { ALL_READ_ROLES, enforcePrincipal, type PrincipalResolver } from "../plugins/csrf-rbac.js";
import type { WakeupBus } from "../services/wakeup.js";

const TERMINAL_EVENT_TYPES = new Set([
  "WORKFLOW_COMPLETED",
  "WORKFLOW_FAILED",
  "WORKFLOW_CANCELED",
  "WORKFLOW_CONTINUED_AS_NEW",
]);

export interface SseRoutesDeps {
  apiPool: pg.Pool;
  wakeupBus: WakeupBus;
  resolvePrincipal: PrincipalResolver;
  heartbeatIntervalMs?: number;
  degradedPollIntervalMs?: number;
}

export function registerSseRoutes(app: FastifyInstance, deps: SseRoutesDeps): void {
  const heartbeatMs = deps.heartbeatIntervalMs ?? 15_000;
  const fallbackPollMs = deps.degradedPollIntervalMs ?? 1_000;
  const tenantFallbackPollMs = deps.degradedPollIntervalMs ?? 3_000;

  // Tenant-wide Run Explorer live SSE notifications
  app.get("/v1/runs/stream", async (req, reply) => {
    const principal = await enforcePrincipal(deps.resolvePrincipal, req, reply, ALL_READ_ROLES);
    if (!principal) return;

    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });

    let closed = false;
    let unsub: (() => void) | null = null;
    let hbTimer: ReturnType<typeof setInterval> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      unsub?.();
      unsub = null;
      if (hbTimer) {
        clearInterval(hbTimer);
        hbTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    };

    req.raw.on("close", cleanup);
    req.raw.on("error", cleanup);
    reply.raw.on("close", cleanup);

    const subUnsub = await deps.wakeupBus.subscribeTenantRunsReady(principal.tenantId, (runId) => {
      if (!closed && !reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(`event: run_updated\ndata: ${JSON.stringify({ runId })}\n\n`);
      }
    });
    if (closed || req.raw.destroyed || reply.raw.destroyed || reply.raw.writableEnded) {
      subUnsub();
      cleanup();
      return;
    }
    unsub = subUnsub;

    hbTimer = setInterval(() => {
      if (!closed && !reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(": heartbeat\n\n");
      }
    }, heartbeatMs);
    hbTimer.unref?.();

    pollTimer = setInterval(() => {
      if (!closed && deps.wakeupBus.isRedisDegraded() && !reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(`event: run_updated\ndata: ${JSON.stringify({ runId: "*" })}\n\n`);
      }
    }, tenantFallbackPollMs);
    pollTimer.unref?.();

    reply.raw.write(`event: connected\ndata: {}\n\n`);
  });

  app.get<{
    Params: { id: string };
    Querystring: { afterSeq?: string; closeOnTerminal?: string };
  }>("/v1/runs/:id/stream", async (req, reply) => {
    const principal = await enforcePrincipal(deps.resolvePrincipal, req, reply, ALL_READ_ROLES);
    if (!principal) return;
    if (!isUuid(req.params.id)) {
      return reply.code(400).send({ error: "Invalid run ID format" });
    }

    const runId = req.params.id;
    const run = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      getWorkflowRun(c, runId),
    );
    if (!run) {
      return reply.code(404).send({ error: "Run not found" });
    }

    const lastEventIdHeader = req.headers["last-event-id"];
    const parsedHeader =
      typeof lastEventIdHeader === "string" && /^\d+$/.test(lastEventIdHeader)
        ? Number(lastEventIdHeader)
        : 0;
    const parsedQuery =
      typeof req.query.afterSeq === "string" && /^\d+$/.test(req.query.afterSeq)
        ? Number(req.query.afterSeq)
        : 0;

    let lastSentSeq = Math.max(parsedHeader, parsedQuery);
    const closeOnTerminal = req.query.closeOnTerminal === "true";

    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });

    let closed = false;
    let setupComplete = false;
    let flushing = false;
    let pendingFlush = false;
    let unsub: (() => void) | null = null;
    let hbTimer: ReturnType<typeof setInterval> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      unsub?.();
      unsub = null;
      if (hbTimer) {
        clearInterval(hbTimer);
        hbTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    };

    req.raw.on("close", cleanup);
    req.raw.on("error", cleanup);
    reply.raw.on("close", cleanup);

    const flushFromDb = async (): Promise<void> => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) return;
      if (flushing) {
        pendingFlush = true;
        return;
      }
      flushing = true;
      try {
        do {
          pendingFlush = false;
          const events = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
            listRunEvents(c, runId, lastSentSeq),
          );
          for (const ev of events) {
            if (closed || reply.raw.destroyed || reply.raw.writableEnded) return;
            if (ev.seq <= lastSentSeq) continue;
            lastSentSeq = ev.seq;
            reply.raw.write(`id: ${ev.seq}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev)}\n\n`);
            if (closeOnTerminal && TERMINAL_EVENT_TYPES.has(ev.eventType)) {
              cleanup();
              return;
            }
          }
        } while (pendingFlush && !closed);
      } catch {
        // Keep stream open on transient DB errors; next wakeup/poll retries
      } finally {
        flushing = false;
      }
    };

    // 1. Await active Redis subscription BEFORE initial DB catch-up to close the subscribe/read race window.
    //    Callbacks arriving while SUBSCRIBE is in-flight mark pendingFlush instead of running before setup completes.
    const subUnsub = await deps.wakeupBus.subscribeRunEventsReady(runId, (seq) => {
      if (closed) return;
      if (seq === 0 || seq > lastSentSeq) {
        if (!setupComplete) {
          pendingFlush = true;
          return;
        }
        void flushFromDb();
      }
    });
    if (closed || req.raw.destroyed || reply.raw.destroyed || reply.raw.writableEnded) {
      subUnsub();
      cleanup();
      return;
    }
    unsub = subUnsub;

    // 2. Heartbeat comment every 15s (also runs periodic reconciliation safety check)
    hbTimer = setInterval(() => {
      if (!closed && !reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(": heartbeat\n\n");
        void flushFromDb();
      }
    }, heartbeatMs);
    hbTimer.unref?.();

    // 3. 1s DB fallback poll whenever Redis is degraded
    pollTimer = setInterval(() => {
      if (!closed && deps.wakeupBus.isRedisDegraded()) {
        void flushFromDb();
      }
    }, fallbackPollMs);
    pollTimer.unref?.();

    setupComplete = true;

    // Initial catch-up
    await flushFromDb();
  });
}
