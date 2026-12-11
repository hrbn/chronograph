import { createPublicKey, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import {
  exportJWK,
  generateKeyPair,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
  type JWK,
} from "jose";
import { z } from "zod";
import { TENANT_ROLES, type QueueMode, type TenantRole } from "@chronograph/protocol";
import type { WorkerPrincipal } from "../plugins/worker-auth.js";

const scryptAsync = promisify(scrypt);

const WORKER_JWT_ISSUER = "chronograph-control-plane";
const WORKER_JWT_AUDIENCE = "chronograph-worker-rpc";
const API_JWT_AUDIENCE = "chronograph-api";

const WorkerJwtClaimsSchema = z.object({
  sub: z.string().min(1),
  tenant_id: z.string().uuid(),
  namespace: z.string().min(1),
  queues: z.array(z.string().min(1)),
  queue_mode: z.enum(["live", "shadow"]),
  worker_build_id: z.string().min(1),
});

const ApiJwtClaimsSchema = z.object({
  sub: z.string().min(1),
  tenant_id: z.string().uuid(),
  roles: z.array(z.enum(TENANT_ROLES)).min(1),
});

export interface ApiTokenPrincipal {
  sub: string;
  tenantId: string;
  roles: TenantRole[];
}

export function hashWorkerSecret(secret: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(secret, salt, 32).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export async function verifyWorkerSecret(secret: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const salt = parts[1]!;
  const expectedHex = parts[2]!;
  if (!/^[0-9a-f]+$/i.test(expectedHex) || expectedHex.length % 2 !== 0) return false;
  const derived = (await scryptAsync(secret, salt, expectedHex.length / 2)) as Buffer;
  const expected = Buffer.from(expectedHex, "hex");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

function normalizePem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("-----BEGIN")) {
    return trimmed.replace(/\\n/g, "\n");
  }
  return Buffer.from(trimmed, "base64").toString("utf8");
}

export interface JwtIssuerConfig {
  activePrivateKeyPem?: string;
  activeKid?: string;
  previousPublicKeyPem?: string;
  previousKid?: string;
  /** When false (default in production/OIDC mode), a missing activePrivateKeyPem leaves isReady()=false instead of minting per-replica ephemeral keys. */
  allowEphemeralKey?: boolean;
}

export interface WorkerJwtIssuer {
  readonly activeKid: string;
  isReady(): boolean;
  getJwks(): { keys: JWK[] };
  signWorkerToken(
    claims: {
      sub: string;
      tenantId: string;
      namespace: string;
      queues: string[];
      queueMode: QueueMode;
      workerBuildId: string;
    },
    ttlSeconds?: number,
  ): Promise<{ accessToken: string; expiresIn: number; expiresAt: string }>;
  verifyWorkerToken(token: string): Promise<WorkerPrincipal | null>;
  signApiToken(
    claims: {
      sub: string;
      tenantId: string;
      roles: string[];
    },
    ttlSeconds?: number,
  ): Promise<{ accessToken: string; expiresIn: number; expiresAt: string }>;
  verifyApiToken(token: string): Promise<ApiTokenPrincipal | null>;
}

export async function createWorkerJwtIssuer(cfg: JwtIssuerConfig = {}): Promise<WorkerJwtIssuer> {
  const activeKid = cfg.activeKid ?? "ed25519-active-1";
  const allowEphemeralKey = cfg.allowEphemeralKey ?? true;
  type JoseKey = Awaited<ReturnType<typeof importPKCS8>>;
  let activePrivateKey: JoseKey | null = null;
  let activePublicKey: JoseKey | null = null;

  if (cfg.activePrivateKeyPem) {
    const pem = normalizePem(cfg.activePrivateKeyPem);
    activePrivateKey = await importPKCS8(pem, "EdDSA", { extractable: true });
    const pubPem = createPublicKey(pem).export({ type: "spki", format: "pem" }).toString();
    activePublicKey = await importSPKI(pubPem, "EdDSA", { extractable: true });
  } else if (allowEphemeralKey) {
    const pair = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
    activePrivateKey = pair.privateKey;
    activePublicKey = pair.publicKey;
  }

  const verifyKeys = new Map<string, JoseKey>();
  const jwks: JWK[] = [];

  if (activePublicKey) {
    verifyKeys.set(activeKid, activePublicKey);
    const activeJwk = await exportJWK(activePublicKey);
    jwks.push({ ...activeJwk, kid: activeKid, use: "sig", alg: "EdDSA" });
  }

  if (cfg.previousPublicKeyPem) {
    const prevKid = cfg.previousKid ?? "ed25519-prev-0";
    const prevKey = await importSPKI(normalizePem(cfg.previousPublicKeyPem), "EdDSA", {
      extractable: true,
    });
    verifyKeys.set(prevKid, prevKey);
    const prevJwk = await exportJWK(prevKey);
    jwks.push({ ...prevJwk, kid: prevKid, use: "sig", alg: "EdDSA" });
  }

  return {
    activeKid,
    isReady: () => activePrivateKey !== null && activePublicKey !== null,
    getJwks: () => ({ keys: jwks }),

    async signWorkerToken(claims, ttlSeconds = 900) {
      if (!activePrivateKey) {
        throw new Error("Worker JWT issuer is not ready: CHRONOGRAPH_JWT_ACTIVE_KEY is not configured");
      }
      const nowMs = Date.now();
      const iatSec = Math.floor(nowMs / 1000);
      // Round exp up to the next whole second + ttlSeconds so advertised expiresIn never
      // exceeds actual token validity even when issued near a second boundary (e.g. .950s).
      const expSec = Math.ceil(nowMs / 1000) + ttlSeconds;
      const accessToken = await new SignJWT({
        tenant_id: claims.tenantId,
        namespace: claims.namespace,
        queues: claims.queues,
        queue_mode: claims.queueMode,
        worker_build_id: claims.workerBuildId,
      })
        .setProtectedHeader({ alg: "EdDSA", kid: activeKid, typ: "JWT" })
        .setIssuer(WORKER_JWT_ISSUER)
        .setAudience(WORKER_JWT_AUDIENCE)
        .setSubject(claims.sub)
        .setIssuedAt(iatSec)
        .setExpirationTime(expSec)
        .sign(activePrivateKey);

      return {
        accessToken,
        expiresIn: ttlSeconds,
        expiresAt: new Date(expSec * 1000).toISOString(),
      };
    },

    async verifyWorkerToken(token) {
      if (!activePublicKey && verifyKeys.size === 0) return null;
      try {
        const { payload } = await jwtVerify(
          token,
          async (protectedHeader) => {
            const kid = protectedHeader.kid;
            if (kid) {
              const matched = verifyKeys.get(kid);
              if (matched) return matched;
            }
            if (!activePublicKey) {
              throw new Error("No active signing key configured");
            }
            return activePublicKey;
          },
          {
            issuer: WORKER_JWT_ISSUER,
            audience: WORKER_JWT_AUDIENCE,
            algorithms: ["EdDSA"],
          },
        );
        const parsed = WorkerJwtClaimsSchema.safeParse(payload);
        if (!parsed.success) return null;
        return {
          sub: parsed.data.sub,
          tenantId: parsed.data.tenant_id,
          namespace: parsed.data.namespace,
          queues: parsed.data.queues,
          queueMode: parsed.data.queue_mode,
          workerBuildId: parsed.data.worker_build_id,
        };
      } catch {
        return null;
      }
    },

    async signApiToken(claims, ttlSeconds = 900) {
      if (!activePrivateKey) {
        throw new Error("JWT issuer is not ready: CHRONOGRAPH_JWT_ACTIVE_KEY is not configured");
      }
      const nowMs = Date.now();
      const iatSec = Math.floor(nowMs / 1000);
      // Round exp up to the next whole second + ttlSeconds so advertised expiresIn never
      // exceeds actual token validity even when issued near a second boundary (e.g. .950s).
      const expSec = Math.ceil(nowMs / 1000) + ttlSeconds;
      const accessToken = await new SignJWT({
        tenant_id: claims.tenantId,
        roles: claims.roles,
      })
        .setProtectedHeader({ alg: "EdDSA", kid: activeKid, typ: "JWT" })
        .setIssuer(WORKER_JWT_ISSUER)
        .setAudience(API_JWT_AUDIENCE)
        .setSubject(claims.sub)
        .setIssuedAt(iatSec)
        .setExpirationTime(expSec)
        .sign(activePrivateKey);

      return {
        accessToken,
        expiresIn: ttlSeconds,
        expiresAt: new Date(expSec * 1000).toISOString(),
      };
    },

    async verifyApiToken(token) {
      if (!activePublicKey && verifyKeys.size === 0) return null;
      try {
        const { payload } = await jwtVerify(
          token,
          async (protectedHeader) => {
            const kid = protectedHeader.kid;
            if (kid) {
              const matched = verifyKeys.get(kid);
              if (matched) return matched;
            }
            if (!activePublicKey) {
              throw new Error("No active signing key configured");
            }
            return activePublicKey;
          },
          {
            issuer: WORKER_JWT_ISSUER,
            audience: API_JWT_AUDIENCE,
            algorithms: ["EdDSA"],
          },
        );
        const parsed = ApiJwtClaimsSchema.safeParse(payload);
        if (!parsed.success) return null;
        return {
          sub: parsed.data.sub,
          tenantId: parsed.data.tenant_id,
          roles: parsed.data.roles,
        };
      } catch {
        return null;
      }
    },
  };
}
