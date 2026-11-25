import type { FastifyRequest } from "fastify";
import type { QueueMode } from "@chronograph/protocol";
import type { ControlPlaneConfig } from "../config.js";
import type { WorkerJwtIssuer } from "../services/jwt-issuer.js";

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
 * Verifies worker Authorization Bearer tokens using Ed25519 JWKS (native jose EdDSA).
 * In CHRONOGRAPH_AUTH_MODE="dev", additionally permits the static dev token + scope headers
 * for local/chaos convenience; in "oidc" mode, only Ed25519 JWTs signed by the Control Plane are accepted.
 */
export function createWorkerAuthVerifier(
  config: ControlPlaneConfig,
  jwtIssuer?: WorkerJwtIssuer,
): WorkerAuthVerifier {
  return async (req: FastifyRequest): Promise<WorkerPrincipal | null> => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) return null;
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) return null;

    if (jwtIssuer && token.split(".").length === 3) {
      const verified = await jwtIssuer.verifyWorkerToken(token);
      if (verified) return verified;
      // Do not fall through if a malformed/invalid JWT was presented
      return null;
    }

    if (config.CHRONOGRAPH_AUTH_MODE !== "dev") {
      return null;
    }
    if (token !== config.CHRONOGRAPH_DEV_WORKER_TOKEN) {
      return null;
    }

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

/** Backwards-compatible alias for Phase 1–2 callers */
export const createDevWorkerAuthVerifier = createWorkerAuthVerifier;
