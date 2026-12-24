import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { lookupOAuthClient } from "@hrbn/chronograph-db";
import type { ChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import { verifyWorkerSecret, type WorkerJwtIssuer } from "../services/jwt-issuer.js";

const DUMMY_SECRET_HASH = `scrypt$00000000000000000000000000000000$${"0".repeat(64)}`;
const DUPLICATE_FORM_PARAM = Symbol("oauth.duplicateFormParam");

export interface OAuthRoutesDeps {
  apiPool: pg.Pool;
  jwtIssuer: WorkerJwtIssuer;
  metrics: ChronographMetrics;
  tokenTtlSeconds?: number;
}

function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, "%20"));
  } catch {
    return value;
  }
}

function parseBasicCredentials(
  header: string | undefined,
): { kind: "none" } | { kind: "malformed" } | { kind: "ok"; clientId: string; clientSecret: string } {
  if (!header) return { kind: "none" };
  const trimmed = header.trim();
  if (!/^basic(?:\s|$)/i.test(trimmed)) return { kind: "none" };
  const match = /^basic\s+(\S+)$/i.exec(trimmed);
  if (!match?.[1]) return { kind: "malformed" };

  let decoded: string;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return { kind: "malformed" };
  }
  const colonIdx = decoded.indexOf(":");
  if (colonIdx <= 0) return { kind: "malformed" };

  const clientId = safeDecodeComponent(decoded.slice(0, colonIdx));
  const clientSecret = safeDecodeComponent(decoded.slice(colonIdx + 1));
  if (!clientId || !clientSecret) return { kind: "malformed" };
  return { kind: "ok", clientId, clientSecret };
}

/**
 * RFC 6749 OAuth2 client_credentials token endpoint (`POST /v1/oauth/token`).
 *
 * Mints short-lived stateless Ed25519 JWTs with `aud: "chronograph-api"` (strictly separated
 * from worker RPC tokens). Already-minted tokens remain valid until `exp` (default 900s).
 */
export function registerOAuthRoutes(app: FastifyInstance, deps: OAuthRoutesDeps): void {
  const ttlSeconds = deps.tokenTtlSeconds ?? 900;

  // Encapsulated plugin so the form-urlencoded parser applies exclusively to /v1/oauth/*
  app.register(async function oauthPlugin(scoped) {
    scoped.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_req, body, done) => {
        const raw = typeof body === "string" ? body : body.toString("utf8");
        const params = new URLSearchParams(raw);
        const parsed: Record<PropertyKey, unknown> = {};
        const seen = new Set<string>();
        for (const [k, v] of params.entries()) {
          if (seen.has(k)) {
            if (parsed[DUPLICATE_FORM_PARAM] === undefined) {
              parsed[DUPLICATE_FORM_PARAM] = k;
            }
          } else {
            seen.add(k);
            parsed[k] = v;
          }
        }
        done(null, parsed);
      },
    );

    scoped.post(
      "/v1/oauth/token",
      {
        config: {
          rateLimit: {
            max: 30,
            timeWindow: 60_000,
            allowList: [],
            keyGenerator: (req) => `oauth-token:${req.ip}`,
            errorResponseBuilder: (_req, ctx) => ({
              statusCode: ctx.statusCode,
              error: "invalid_request",
              error_description: "OAuth token rate limit exceeded",
            }),
          },
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        reply.header("pragma", "no-cache");

        const body =
          req.body && typeof req.body === "object"
            ? (req.body as Record<PropertyKey, unknown>)
            : {};

        // RFC 6749 §3.2 & §5.2: request parameters MUST NOT be included more than once
        const duplicateParam = body[DUPLICATE_FORM_PARAM];
        if (typeof duplicateParam === "string") {
          deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "OAUTH_DUPLICATE_PARAM" });
          return reply.code(400).send({
            error: "invalid_request",
            error_description: `Duplicate request parameter: ${duplicateParam}`,
          });
        }

        const grantType = typeof body.grant_type === "string" ? body.grant_type : "";
        if (!grantType) {
          deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "OAUTH_MISSING_GRANT_TYPE" });
          return reply.code(400).send({
            error: "invalid_request",
            error_description: "grant_type is required",
          });
        }
        if (grantType !== "client_credentials") {
          deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "OAUTH_UNSUPPORTED_GRANT" });
          return reply.code(400).send({
            error: "unsupported_grant_type",
            error_description: "Only grant_type=client_credentials is supported",
          });
        }

        const basic = parseBasicCredentials(req.headers.authorization);
        if (basic.kind === "malformed") {
          deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "OAUTH_MALFORMED_BASIC" });
          reply.header("www-authenticate", 'Basic realm="chronograph-oauth"');
          return reply.code(401).send({
            error: "invalid_client",
            error_description: "Malformed Basic authorization header",
          });
        }

        const bodyClientId = typeof body.client_id === "string" ? body.client_id : "";
        const bodyClientSecret = typeof body.client_secret === "string" ? body.client_secret : "";
        const hasBodyCreds = bodyClientId.length > 0 || bodyClientSecret.length > 0;

        if (basic.kind === "ok" && hasBodyCreds) {
          deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "OAUTH_MULTIPLE_AUTH_METHODS" });
          return reply.code(400).send({
            error: "invalid_request",
            error_description: "Must not provide client credentials in both Authorization header and body",
          });
        }

        let clientId: string;
        let clientSecret: string;
        if (basic.kind === "ok") {
          clientId = basic.clientId;
          clientSecret = basic.clientSecret;
        } else if (bodyClientId.length > 0 && bodyClientSecret.length > 0) {
          clientId = bodyClientId;
          clientSecret = bodyClientSecret;
        } else {
          deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "OAUTH_MISSING_CREDENTIALS" });
          reply.header("www-authenticate", 'Basic realm="chronograph-oauth"');
          return reply.code(401).send({
            error: "invalid_client",
            error_description: "Missing OAuth2 client credentials",
          });
        }

        const client = await lookupOAuthClient(deps.apiPool, clientId);
        const secretValid = await verifyWorkerSecret(
          clientSecret,
          client?.secretHash ?? DUMMY_SECRET_HASH,
        );
        if (!client || !secretValid || client.revokedAt !== null) {
          deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "OAUTH_INVALID_CLIENT" });
          if (basic.kind === "ok") {
            reply.header("www-authenticate", 'Basic realm="chronograph-oauth"');
          }
          return reply.code(401).send({
            error: "invalid_client",
            error_description: "Invalid or revoked OAuth2 client credentials",
          });
        }

        // RFC 6749 §3.3: validate requested `scope` (space-delimited Chronograph roles).
        // Omitted or blank scope grants all roles assigned to the client; any unknown or
        // unauthorized scope fails with `400 invalid_scope`.
        let grantedRoles: string[] = client.roles;
        if (body.scope !== undefined) {
          if (typeof body.scope !== "string") {
            deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "OAUTH_INVALID_SCOPE" });
            return reply.code(400).send({
              error: "invalid_request",
              error_description: "scope must be a string",
            });
          }
          const trimmedScope = body.scope.trim();
          if (trimmedScope.length > 0) {
            const requestedScopes = [...new Set(trimmedScope.split(/\s+/))];
            const allowedSet = new Set(client.roles);
            const unauthorized = requestedScopes.filter((s) => !allowedSet.has(s));
            if (unauthorized.length > 0) {
              deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "OAUTH_INVALID_SCOPE" });
              return reply.code(400).send({
                error: "invalid_scope",
                error_description: `Requested scope is invalid or not permitted for this client: ${unauthorized.join(" ")}`,
              });
            }
            grantedRoles = requestedScopes;
          }
        }

        if (!deps.jwtIssuer.isReady()) {
          return reply.code(503).send({
            error: "temporarily_unavailable",
            error_description: "Token signing key is not ready",
          });
        }

        const signed = await deps.jwtIssuer.signApiToken(
          {
            sub: `oauth-client:${client.clientId}`,
            tenantId: client.tenantId,
            roles: grantedRoles,
          },
          ttlSeconds,
        );

        return reply.code(200).send({
          access_token: signed.accessToken,
          token_type: "Bearer" as const,
          expires_in: signed.expiresIn,
          scope: grantedRoles.join(" "),
        });
      },
    );
  });
}
