import type { FastifyReply, FastifyRequest } from "fastify";
import { jwtVerify, SignJWT } from "jose";
import type pg from "pg";
import { z } from "zod";
import { getUserRoles, withTenantTx } from "@chronograph/db";
import { isUuid, TENANT_ROLES, type TenantRole } from "@chronograph/protocol";
import type { ChronographMetrics } from "@chronograph/protocol/telemetry";
import type { ControlPlaneConfig } from "../config.js";

export const SESSION_COOKIE_NAME = "chronograph_session";
export const OIDC_PKCE_COOKIE_NAME = "chronograph_oidc_pkce";

export const ALL_READ_ROLES: readonly TenantRole[] = TENANT_ROLES;
export const OPERATOR_ROLES: readonly TenantRole[] = ["operator", "tenant_admin"];

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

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
  userId: string;
  tenantId: string;
  actorId: string;
  email: string;
  roles: string[];
  authMethod: "session" | "dev";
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

export type PrincipalGuardResult =
  | { ok: true; principal: AuthenticatedPrincipal }
  | { ok: false; status: 401 | 403; error: string };

export type PrincipalResolver = (
  req: FastifyRequest,
  requiredRoles?: readonly TenantRole[],
) => Promise<PrincipalGuardResult>;

export function createSessionAndRbacResolver(deps: {
  config: ControlPlaneConfig;
  apiPool: pg.Pool;
  metrics: ChronographMetrics;
}): PrincipalResolver {
  const { config, apiPool, metrics } = deps;
  const allowedOrigin = config.WEBAUTHN_ORIGIN;

  return async (req, requiredRoles) => {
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

      // Per-request tenant_memberships RBAC lookup under tenant RLS
      const roles = await withTenantTx(apiPool, claims.tenantId, (c) =>
        getUserRoles(c, claims.userId),
      );

      if (requiredRoles && requiredRoles.length > 0) {
        const allowed: readonly string[] = requiredRoles;
        const permitted = roles.some((r) => allowed.includes(r));
        if (!permitted) {
          metrics.authFailuresTotal.inc({ status: "403", error_class: "RBAC_FORBIDDEN" });
          return {
            ok: false,
            status: 403,
            error: `Insufficient role; requires one of: ${requiredRoles.join(", ")}`,
          };
        }
      }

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

    // In oidc mode, unauthenticated requests without a valid session cookie are strictly denied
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
