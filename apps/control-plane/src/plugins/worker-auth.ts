import type { FastifyRequest } from "fastify";
import type { QueueMode } from "@chronograph/protocol";
import type { ControlPlaneConfig } from "../config.js";

export interface WorkerPrincipal {
  sub: string;
  tenantId: string;
  namespace: string;
  queues: string[];
  queueMode: QueueMode;
  workerBuildId: string;
}

export type WorkerAuthVerifier = (req: FastifyRequest) => Promise<WorkerPrincipal | null>;

/**
 * Pluggable worker authentication verifier.
 * Phase 1-2 uses static dev token + scope headers; Phase 3 swaps in Ed25519 JWKS verification
 * without modifying worker RPC routes.
 */
export function createDevWorkerAuthVerifier(config: ControlPlaneConfig): WorkerAuthVerifier {
  return async (req: FastifyRequest): Promise<WorkerPrincipal | null> => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) return null;
    const token = authHeader.slice("Bearer ".length).trim();
    if (token !== config.CHRONOGRAPH_DEV_WORKER_TOKEN) return null;

    const tenantId = String(req.headers["x-chronograph-tenant-id"] ?? "");
    if (!tenantId) return null;

    const namespace = String(req.headers["x-chronograph-namespace"] ?? "default");
    const queuesHeader = String(req.headers["x-chronograph-queues"] ?? "default");
    const queues = queuesHeader
      .split(",")
      .map((q) => q.trim())
      .filter(Boolean);
    const queueModeRaw = String(req.headers["x-chronograph-queue-mode"] ?? "live");
    const queueMode: QueueMode = queueModeRaw === "shadow" ? "shadow" : "live";
    const workerBuildId = String(req.headers["x-chronograph-build-id"] ?? "dev");

    return {
      sub: `dev-worker:${tenantId}`,
      tenantId,
      namespace,
      queues,
      queueMode,
      workerBuildId,
    };
  };
}
