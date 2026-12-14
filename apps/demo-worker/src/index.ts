import os from "node:os";
import type { QueueMode } from "@hrbn/chronograph-protocol";
import { initOtelSdk } from "@hrbn/chronograph-protocol/telemetry";
import {
  ChronographWorker,
  createClientCredentialsAuthProvider,
  HttpWorkerTransport,
} from "@hrbn/chronograph-worker";
import { payoutActivities } from "./activities/payout.activities.js";
import { vendorPayoutWorkflow } from "./workflows/vendor-payout.workflow.js";

async function resolveWorkerId(): Promise<string> {
  if (process.env.CHRONOGRAPH_WORKER_ID) {
    return process.env.CHRONOGRAPH_WORKER_ID;
  }
  const metadataUri = process.env.ECS_CONTAINER_METADATA_URI_V4;
  if (metadataUri) {
    try {
      const res = await fetch(`${metadataUri}/task`, { signal: AbortSignal.timeout(1_500) });
      if (res.ok) {
        const data = (await res.json()) as { TaskARN?: string };
        if (data.TaskARN) {
          return data.TaskARN;
        }
      }
    } catch {
      // Fallback to hostname when metadata endpoint is unavailable
    }
  }
  return `demo-worker-${os.hostname()}`;
}

async function main(): Promise<void> {
  const otel = initOtelSdk(
    process.env.CHRONOGRAPH_QUEUE_MODE === "shadow"
      ? "chronograph-worker-shadow"
      : "chronograph-worker-live",
  );
  const controlPlaneUrl = process.env.CHRONOGRAPH_CONTROL_PLANE_URL ?? "http://localhost:8080";
  const queueName = process.env.CHRONOGRAPH_QUEUE_NAME ?? "payments";
  const queueMode = (process.env.CHRONOGRAPH_QUEUE_MODE === "shadow" ? "shadow" : "live") as QueueMode;
  const devToken = process.env.CHRONOGRAPH_DEV_WORKER_TOKEN ?? "dev-worker-token";
  const devTenantId = process.env.CHRONOGRAPH_DEV_TENANT_ID;
  const leaseDurationMs = Number(process.env.CHRONOGRAPH_LEASE_DURATION_MS ?? "30000");
  const pollWaitMs = Number(process.env.CHRONOGRAPH_POLL_WAIT_MS ?? "5000");
  const drainTimeoutMs = Number(process.env.CHRONOGRAPH_DRAIN_TIMEOUT_MS ?? "30000");
  const concurrency = Number(process.env.CHRONOGRAPH_CONCURRENCY ?? "4");
  const maxBatchSize = Number(process.env.CHRONOGRAPH_MAX_BATCH_SIZE ?? String(Math.max(4, concurrency)));
  const workerBuildId = process.env.CHRONOGRAPH_WORKER_BUILD_ID ?? "demo-v1";
  const workerId = await resolveWorkerId();

  const clientId = process.env.CHRONOGRAPH_WORKER_CLIENT_ID;
  const clientSecret = process.env.CHRONOGRAPH_WORKER_CLIENT_SECRET;

  const authProvider =
    clientId && clientSecret
      ? createClientCredentialsAuthProvider({
          baseUrl: controlPlaneUrl,
          clientId,
          clientSecret,
          workerBuildId,
        })
      : null;

  const transport = new HttpWorkerTransport({
    baseUrl: controlPlaneUrl,
    getHeaders: authProvider
      ? () => authProvider.getHeaders()
      : async () => ({
          authorization: `Bearer ${devToken}`,
          ...(devTenantId ? { "x-chronograph-tenant-id": devTenantId } : {}),
          "x-chronograph-queues": queueName,
          "x-chronograph-queue-mode": queueMode,
          "x-chronograph-build-id": workerBuildId,
        }),
    ...(authProvider ? { onClose: () => authProvider.stop() } : {}),
  });

  const worker = new ChronographWorker({
    transport,
    queueName,
    queueMode,
    workerId,
    workerBuildId,
    workflows: [vendorPayoutWorkflow],
    activities: payoutActivities,
    leaseDurationMs,
    pollWaitMs,
    drainTimeoutMs,
    concurrency,
    maxBatchSize,
    onError: (err) => {
      console.error(JSON.stringify({ level: "error", workerId, msg: "Worker poll error", err: String(err) }));
    },
  });

  console.log(
    JSON.stringify({
      level: "info",
      workerId,
      workerBuildId,
      controlPlaneUrl,
      queueName,
      queueMode,
      leaseDurationMs,
      concurrency,
      msg: "Starting Chronograph demo worker",
    }),
  );

  worker.start();

  const shutdown = async (sig: string) => {
    console.log(JSON.stringify({ level: "info", workerId, signal: sig, msg: "Draining worker on signal" }));
    await worker.stop();
    await otel.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Fatal demo worker error:", err);
  process.exit(1);
});
