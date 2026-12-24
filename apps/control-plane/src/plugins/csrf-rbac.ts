import type { FastifyReply, FastifyRequest } from "fastify";
import { jwtVerify, SignJWT } from "jose";
import type pg from "pg";
import { z } from "zod";
import { getUserRoles, lookupApiKey, touchApiKeyLastUsed, withTenantTx } from "@hrbn/chronograph-db";
import { isUuid, TENANT_ROLES, type TenantRole } from "@hrbn/chronograph-protocol";
import type { ChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import type { ControlPlaneConfig } from "../config.js";
import { verifyWorkerSecret, type WorkerJwtIssuer } from "../services/jwt-issuer.js";

export const SESSION_COOKIE_NAME = "chronograph_session";
export const OIDC_PKCE_COOKIE_NAME = "chronograph_oidc_pkce";

export const ALL_READ_ROLES: readonly TenantRole[] = TENANT_ROLES;
export const OPERATOR_ROLES: readonly TenantRole[] = ["operator", "tenant_admin"];
export const TENANT_ADMIN_ROLES: readonly TenantRole[] = ["tenant_admin"];

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const DUMMY_SECRET_HASH = `scrypt$00000000000000000000000000000000$${"0".repeat(64)}`;
const API_KEY_LAST_USED_MIN_INTERVAL_MS = 60_000;
const API_KEY_TOKEN_RE = /^(chg_[a-z]+_[0-9a-zA-Z]+)_([0-9a-zA-Z_-]{16,})$/;

const SessionPayloadSchema = z.object({
  sub: z.string().min(1),
  user_id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  email: z.string().min(1),
});

export interface SessionClaims {
  oidcSub: string;
  userId: string;
  tenantId: string;
  email: string;
}

export interface AuthenticatedPrincipal {
  userId: string | null;
  tenantId: string;
  actorId: string;
  email: string | null;
  roles: string[];
  authMethod: "session" | "api_key" | "oauth2" | "dev";
}

export type ParsedBearerHeader =
  | { kind: "none" }
  | { kind: "malformed" }
  | { kind: "token"; token: string };

/**
 * RFC 7235 §2.1 case-insensitive Bearer Authorization header parser.
 * Distinguishes absent/non-Bearer headers (`none`) from malformed Bearer headers (`malformed`)
 * so callers can fail closed without falling back to cookies or dev headers.
 */
export function parseBearerHeader(header: string | undefined): ParsedBearerHeader {
  if (typeof header !== "string") return { kind: "none" };
  const trimmed = header.trim();
  if (!/^bearer(?:\s|$)/i.test(trimmed)) return { kind: "none" };
  const match = /^bearer\s+(\S+)$/i.exec(trimmed);
  if (!match?.[1]) return { kind: "malformed" };
  return { kind: "token", token: match[1] };
}

export function parseApiKeyToken(token: string): { keyPrefix: string; secret: string } | null {
  const match = API_KEY_TOKEN_RE.exec(token);
  if (!match?.[1] || !match[2]) return null;
  return { keyPrefix: match[1], secret: match[2] };
}

export async function signSessionToken(
  secret: string,
  claims: SessionClaims,
  ttlSeconds = 28_800,
): Promise<string> {
  const key = new TextEncoder().encode(secret);
  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({
    user_id: claims.userId,
    tenant_id: claims.tenantId,
    email: claims.email,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer("chronograph-session")
    .setSubject(claims.oidcSub)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + ttlSeconds)
    .sign(key);
}

export async function verifySessionToken(
  secret: string,
  token: string,
): Promise<SessionClaims | null> {
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(token, key, {
      issuer: "chronograph-session",
      algorithms: ["HS256"],
    });
    const parsed = SessionPayloadSchema.safeParse(payload);
    if (!parsed.success) return null;
    return {
      oidcSub: parsed.data.sub,
      userId: parsed.data.user_id,
      tenantId: parsed.data.tenant_id,
      email: parsed.data.email,
    };
  } catch {
    return null;
  }
}

export function validateCsrfHeaders(req: FastifyRequest, allowedOrigin: string): boolean {
  if (!MUTATING_METHODS.has(req.method.toUpperCase())) {
    return true;
  }

  const secFetchSite = req.headers["sec-fetch-site"];
  if (typeof secFetchSite === "string" && secFetchSite.length > 0) {
    if (secFetchSite !== "same-origin" && secFetchSite !== "none") {
      return false;
    }
  }

  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0) {
    return origin === allowedOrigin;
  }

  // Require either a valid Origin or Sec-Fetch-Site: same-origin on cookie-authenticated mutations
  return secFetchSite === "same-origin";
}

export type PrincipalAuthResult =
  | { ok: true; principal: AuthenticatedPrincipal }
  | { ok: false; status: 401 | 403; error: string };

export type PrincipalGuardResult = PrincipalAuthResult;

export type RequestAuthenticator = (req: FastifyRequest) => Promise<PrincipalAuthResult>;

/**
 * Lightweight pre-rate-limit tenant resolver: verifies session cookies and OAuth2 JWTs
 * purely in-memory (ZERO database queries) so throttled 429 session floods cannot exhaust
 * DB connections via `getUserRoles`. For `Bearer chg_...` API keys (already bounded by
 * Stage 1 pre-auth IP cap), caches key verification without running `last_used_at` writes.
 */
export type RateLimitTenantResolver = (req: FastifyRequest) => Promise<string | null>;

export type PrincipalResolver = (
  req: FastifyRequest,
  requiredRoles?: readonly TenantRole[],
) => Promise<PrincipalGuardResult>;

export function hasAuthCredential(req: FastifyRequest, authMode: ControlPlaneConfig["CHRONOGRAPH_AUTH_MODE"]): boolean {
  if (parseBearerHeader(req.headers.authorization).kind !== "none") {
    return true;
  }
  if (typeof req.cookies?.[SESSION_COOKIE_NAME] === "string" && req.cookies[SESSION_COOKIE_NAME].length > 0) {
    return true;
  }
  if (authMode === "dev") {
    const hdr = req.headers["x-chronograph-tenant-id"];
    if (typeof hdr === "string" && hdr.length > 0) return true;
  }
  return false;
}

export function createAuthResolvers(deps: {
  config: ControlPlaneConfig;
  apiPool: pg.Pool;
  metrics: ChronographMetrics;
  jwtIssuer?: WorkerJwtIssuer;
}): {
  resolveRateLimitTenant: RateLimitTenantResolver;
  authenticateRequest: RequestAuthenticator;
  resolvePrincipal: PrincipalResolver;
} {
  const { config, apiPool, metrics, jwtIssuer } = deps;
  const allowedOrigin = config.WEBAUTHN_ORIGIN;
  // Memoize BASE authentication only (never RBAC role checks) so route handlers run auth
  // at most once per request without bypassing RBAC.
  const authCache = new WeakMap<FastifyRequest, Promise<PrincipalAuthResult>>();
  // Separate cache for pre-rate-limit Bearer verification (OAuth2 JWT / API key lookup) so
  // Stage 2 keyGenerator and post-rate-limit authenticateRequest never double-run crypto/scrypt,
  // while session cookie membership DB queries and API-key last_used_at writes stay post-rate-limit.
  type VerifiedBearerResult =
    | { ok: true; principal: AuthenticatedPrincipal; apiKeyTouch?: { id: string; tenantId: string; isStale: boolean } }
    | { ok: false; status: 401; error: string };
  const bearerCache = new WeakMap<FastifyRequest, Promise<VerifiedBearerResult>>();

  const verifyBearerOnce = (req: FastifyRequest, bearer: Exclude<ParsedBearerHeader, { kind: "none" }>): Promise<VerifiedBearerResult> => {
    let pending = bearerCache.get(req);
    if (pending) return pending;
    pending = (async (): Promise<VerifiedBearerResult> => {
      if (bearer.kind === "malformed") {
        metrics.authFailuresTotal.inc({ status: "401", error_class: "MALFORMED_BEARER_HEADER" });
        return { ok: false, status: 401, error: "Malformed Authorization Bearer header" };
      }
      const token = bearer.token;
      if (token.startsWith("chg_")) {
        const parsedKey = parseApiKeyToken(token);
        if (!parsedKey) {
          metrics.authFailuresTotal.inc({ status: "401", error_class: "API_KEY_INVALID" });
          return { ok: false, status: 401, error: "Invalid API key" };
        }
        const record = await lookupApiKey(apiPool, parsedKey.keyPrefix);
        const secretValid = await verifyWorkerSecret(
          parsedKey.secret,
          record?.secretHash ?? DUMMY_SECRET_HASH,
        );
        if (!record || !secretValid) {
          metrics.authFailuresTotal.inc({ status: "401", error_class: "API_KEY_INVALID" });
          return { ok: false, status: 401, error: "Invalid API key" };
        }
        if (record.revokedAt !== null) {
          metrics.authFailuresTotal.inc({ status: "401", error_class: "API_KEY_REVOKED" });
          return { ok: false, status: 401, error: "API key has been revoked" };
        }
        if (record.expiresAt !== null && Date.parse(record.expiresAt) <= Date.now()) {
          metrics.authFailuresTotal.inc({ status: "401", error_class: "API_KEY_EXPIRED" });
          return { ok: false, status: 401, error: "API key has expired" };
        }

        const isStale =
          record.lastUsedAt === null ||
          Date.now() - Date.parse(record.lastUsedAt) >= API_KEY_LAST_USED_MIN_INTERVAL_MS;

        return {
          ok: true,
          principal: {
            userId: null,
            tenantId: record.tenantId,
            actorId: `api-key:${record.keyPrefix}`,
            email: null,
            roles: record.roles,
            authMethod: "api_key",
          },
          apiKeyTouch: { id: record.id, tenantId: record.tenantId, isStale },
        };
      }

      if (jwtIssuer && token.split(".").length === 3) {
        const verified = await jwtIssuer.verifyApiToken(token);
        if (verified) {
          return {
            ok: true,
            principal: {
              userId: null,
              tenantId: verified.tenantId,
              actorId: verified.sub,
              email: null,
              roles: verified.roles,
              authMethod: "oauth2",
            },
          };
        }
        metrics.authFailuresTotal.inc({ status: "401", error_class: "OAUTH_JWT_INVALID" });
        return { ok: false, status: 401, error: "Invalid or expired Bearer token" };
      }

      metrics.authFailuresTotal.inc({ status: "401", error_class: "INVALID_BEARER_TOKEN" });
      return { ok: false, status: 401, error: "Invalid Bearer token" };
    })();
    bearerCache.set(req, pending);
    return pending;
  };

  // Pre-rate-limit tenant resolution: NEVER queries chronograph.tenant_memberships or writes last_used_at.
  const resolveRateLimitTenant: RateLimitTenantResolver = async (req) => {
    const bearer = parseBearerHeader(req.headers.authorization);
    if (bearer.kind !== "none") {
      const res = await verifyBearerOnce(req, bearer);
      return res.ok ? res.principal.tenantId : null;
    }

    const sessionCookie = req.cookies?.[SESSION_COOKIE_NAME];
    if (sessionCookie) {
      const claims = await verifySessionToken(config.CHRONOGRAPH_SESSION_SECRET, sessionCookie);
      return claims ? claims.tenantId : null;
    }

    if (config.CHRONOGRAPH_AUTH_MODE === "dev") {
      const headerTenant = req.headers["x-chronograph-tenant-id"];
      if (typeof headerTenant === "string" && isUuid(headerTenant)) {
        return headerTenant;
      }
    }
    return null;
  };

  const doAuthenticate = async (req: FastifyRequest): Promise<PrincipalAuthResult> => {
    const bearer = parseBearerHeader(req.headers.authorization);
    if (bearer.kind !== "none") {
      const res = await verifyBearerOnce(req, bearer);
      if (!res.ok) return res;
      // Deferred post-rate-limit last_used_at write (skipped when fresh < 60s)
      if (res.apiKeyTouch?.isStale) {
        try {
          await withTenantTx(apiPool, res.apiKeyTouch.tenantId, (c) =>
            touchApiKeyLastUsed(c, res.apiKeyTouch!.id),
          );
        } catch {
          // Best-effort last_used_at audit touch must not fail an authenticated request
        }
      }
      return { ok: true, principal: res.principal };
    }

    const sessionCookie = req.cookies?.[SESSION_COOKIE_NAME];
    if (sessionCookie) {
      const claims = await verifySessionToken(config.CHRONOGRAPH_SESSION_SECRET, sessionCookie);
      if (!claims) {
        metrics.authFailuresTotal.inc({ status: "401", error_class: "INVALID_SESSION_COOKIE" });
        return { ok: false, status: 401, error: "Invalid or expired session cookie" };
      }

      if (!validateCsrfHeaders(req, allowedOrigin)) {
        metrics.authFailuresTotal.inc({ status: "403", error_class: "CSRF_REJECTED" });
        return { ok: false, status: 403, error: "CSRF validation failed (Origin/Sec-Fetch-Site mismatch)" };
      }

      // Per-request tenant_memberships RBAC lookup under tenant RLS (deferred until after rate limit)
      const roles = await withTenantTx(apiPool, claims.tenantId, (c) =>
        getUserRoles(c, claims.userId),
      );

      return {
        ok: true,
        principal: {
          userId: claims.userId,
          tenantId: claims.tenantId,
          actorId: claims.userId,
          email: claims.email,
          roles,
          authMethod: "session",
        },
      };
    }

    // In oidc mode, unauthenticated requests without valid Bearer or session cookie are denied
    if (config.CHRONOGRAPH_AUTH_MODE !== "dev") {
      metrics.authFailuresTotal.inc({ status: "401", error_class: "MISSING_SESSION" });
      return { ok: false, status: 401, error: "Authentication required" };
    }

    // Dev-mode fallback for Phase 1–2 tests & chaos harness
    const headerTenant = req.headers["x-chronograph-tenant-id"];
    const tenantId =
      typeof headerTenant === "string" && isUuid(headerTenant)
        ? headerTenant
        : config.CHRONOGRAPH_DEV_TENANT_ID;
    if (!tenantId) {
      return { ok: false, status: 401, error: "Unauthorized" };
    }
    const headerActor = req.headers["x-chronograph-actor-id"];
    const actorId =
      typeof headerActor === "string" && headerActor.length > 0 ? headerActor : "dev-operator";

    return {
      ok: true,
      principal: {
        userId: isUuid(actorId) ? actorId : "00000000-0000-4000-8000-000000000000",
        tenantId,
        actorId,
        email: "dev@chronograph.local",
        roles: ["tenant_admin", "operator", "finance_approver", "viewer"],
        authMethod: "dev",
      },
    };
  };

  const authenticateRequest: RequestAuthenticator = (req) => {
    let pending = authCache.get(req);
    if (!pending) {
      pending = doAuthenticate(req);
      authCache.set(req, pending);
    }
    return pending;
  };

  const resolvePrincipal: PrincipalResolver = async (req, requiredRoles) => {
    const authRes = await authenticateRequest(req);
    if (!authRes.ok) {
      return authRes;
    }

    if (requiredRoles && requiredRoles.length > 0) {
      const allowed: readonly string[] = requiredRoles;
      const permitted = authRes.principal.roles.some((r) => allowed.includes(r));
      if (!permitted) {
        metrics.authFailuresTotal.inc({ status: "403", error_class: "RBAC_FORBIDDEN" });
        return {
          ok: false,
          status: 403,
          error: `Insufficient role; requires one of: ${requiredRoles.join(", ")}`,
        };
      }
    }

    return authRes;
  };

  return { resolveRateLimitTenant, authenticateRequest, resolvePrincipal };
}

export function createSessionAndRbacResolver(deps: {
  config: ControlPlaneConfig;
  apiPool: pg.Pool;
  metrics: ChronographMetrics;
  jwtIssuer?: WorkerJwtIssuer;
}): PrincipalResolver {
  return createAuthResolvers(deps).resolvePrincipal;
}

export async function enforcePrincipal(
  resolver: PrincipalResolver,
  req: FastifyRequest,
  reply: FastifyReply,
  requiredRoles?: readonly TenantRole[],
): Promise<AuthenticatedPrincipal | null> {
  const res = await resolver(req, requiredRoles);
  if (!res.ok) {
    await reply.code(res.status).send({ error: res.error });
    return null;
  }
  return res.principal;
}
