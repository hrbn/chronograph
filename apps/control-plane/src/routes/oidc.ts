import { createHash, createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import type pg from "pg";
import { z } from "zod";
import { lookupOidcUser } from "@hrbn/chronograph-db";
import type { ChronographMetrics } from "@hrbn/chronograph-protocol/telemetry";
import type { ControlPlaneConfig } from "../config.js";
import {
  enforcePrincipal,
  OIDC_PKCE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  signSessionToken,
  validateCsrfHeaders,
  type PrincipalResolver,
} from "../plugins/csrf-rbac.js";

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function sha256Base64Url(value: string): string {
  return toBase64Url(createHash("sha256").update(value, "utf8").digest());
}

export function isOidcLoginConfigured(config: ControlPlaneConfig): boolean {
  return Boolean(
    config.OIDC_ISSUER_EXTERNAL &&
      config.OIDC_CLIENT_ID &&
      config.OIDC_JWKS_INTERNAL_URL &&
      config.OIDC_TOKEN_INTERNAL_URL,
  );
}

export function isPasswordLoginConfigured(config: ControlPlaneConfig): boolean {
  return Boolean(
    config.COGNITO_ENDPOINT_INTERNAL_URL &&
      config.OIDC_CLIENT_ID &&
      config.OIDC_ISSUER_EXTERNAL &&
      config.OIDC_JWKS_INTERNAL_URL,
  );
}

export function computeCognitoSecretHash(
  username: string,
  clientId: string,
  clientSecret: string,
): string {
  return createHmac("sha256", clientSecret)
    .update(`${username}${clientId}`, "utf8")
    .digest("base64");
}

export function buildCognitoPasswordAuthBody(opts: {
  clientId: string;
  clientSecret?: string | undefined;
  email: string;
  password: string;
}): {
  AuthFlow: "USER_PASSWORD_AUTH";
  ClientId: string;
  AuthParameters: Record<string, string>;
} {
  const authParameters: Record<string, string> = {
    USERNAME: opts.email,
    PASSWORD: opts.password,
  };
  if (opts.clientSecret) {
    authParameters.SECRET_HASH = computeCognitoSecretHash(
      opts.email,
      opts.clientId,
      opts.clientSecret,
    );
  }
  return {
    AuthFlow: "USER_PASSWORD_AUTH",
    ClientId: opts.clientId,
    AuthParameters: authParameters,
  };
}

export function buildOidcTokenExchangeParams(opts: {
  clientId: string;
  clientSecret?: string | undefined;
  redirectUri: string;
  code: string;
  codeVerifier: string;
}): URLSearchParams {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    code: opts.code,
    code_verifier: opts.codeVerifier,
  });
  if (opts.clientSecret) {
    params.set("client_secret", opts.clientSecret);
  }
  return params;
}

const PkceStateSchema = z.object({
  state: z.string().min(1),
  code_verifier: z.string().min(1),
});

const PasswordLoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export interface OidcRoutesDeps {
  config: ControlPlaneConfig;
  apiPool: pg.Pool;
  metrics: ChronographMetrics;
  resolvePrincipal: PrincipalResolver;
}

export function registerOidcRoutes(app: FastifyInstance, deps: OidcRoutesDeps): void {
  const { config, apiPool, metrics, resolvePrincipal } = deps;
  const isSecureOrigin = config.WEBAUTHN_ORIGIN.startsWith("https://");
  const sessionSecretBytes = new TextEncoder().encode(config.CHRONOGRAPH_SESSION_SECRET);

  const jwksResolver = config.OIDC_JWKS_INTERNAL_URL
    ? createRemoteJWKSet(new URL(config.OIDC_JWKS_INTERNAL_URL))
    : null;

  async function verifyIdTokenAndEstablishSession(
    idToken: string,
  ): Promise<{ cookieValue: string; userId: string; tenantId: string; email: string } | null> {
    if (!jwksResolver || !config.OIDC_ISSUER_EXTERNAL || !config.OIDC_CLIENT_ID) {
      return null;
    }
    const { payload } = await jwtVerify(idToken, jwksResolver, {
      issuer: config.OIDC_ISSUER_EXTERNAL,
      audience: config.OIDC_CLIENT_ID,
    });
    const sub = typeof payload.sub === "string" ? payload.sub : null;
    if (!sub) return null;

    const user = await lookupOidcUser(apiPool, sub);
    if (!user) return null;

    const cookieValue = await signSessionToken(config.CHRONOGRAPH_SESSION_SECRET, {
      oidcSub: sub,
      userId: user.userId,
      tenantId: user.tenantId,
      email: user.email,
    });
    return { cookieValue, userId: user.userId, tenantId: user.tenantId, email: user.email };
  }

  app.get("/v1/auth/login", async (_req, reply) => {
    if (!isOidcLoginConfigured(config)) {
      return reply.code(501).send({ error: "OIDC is not configured on this Control Plane instance" });
    }

    const state = toBase64Url(randomBytes(24));
    const codeVerifier = toBase64Url(randomBytes(32));
    const codeChallenge = sha256Base64Url(codeVerifier);

    const pkceJwt = await new SignJWT({ state, code_verifier: codeVerifier })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(sessionSecretBytes);

    reply.setCookie(OIDC_PKCE_COOKIE_NAME, pkceJwt, {
      httpOnly: true,
      sameSite: "lax",
      secure: isSecureOrigin,
      path: "/v1/auth",
      maxAge: 300,
    });

    const authorizeEndpoint =
      config.OIDC_AUTHORIZE_URL ??
      `${config.OIDC_ISSUER_EXTERNAL!.replace(/\/$/, "")}/oauth2/authorize`;
    const url = new URL(authorizeEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", config.OIDC_CLIENT_ID!);
    url.searchParams.set("redirect_uri", config.OIDC_REDIRECT_URI);
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");

    return reply.redirect(url.toString());
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    "/v1/auth/callback",
    async (req, reply) => {
      if (req.query.error) {
        metrics.authFailuresTotal.inc({ status: "401", error_class: "OIDC_CALLBACK_ERROR" });
        return reply.code(401).send({ error: `OIDC error: ${req.query.error}` });
      }
      const { code, state } = req.query;
      const pkceCookie = req.cookies?.[OIDC_PKCE_COOKIE_NAME];
      if (!code || !state || !pkceCookie) {
        metrics.authFailuresTotal.inc({ status: "400", error_class: "OIDC_MISSING_STATE" });
        return reply.code(400).send({ error: "Missing OIDC code, state, or PKCE cookie" });
      }

      let verifier: string;
      try {
        const { payload } = await jwtVerify(pkceCookie, sessionSecretBytes, {
          algorithms: ["HS256"],
        });
        const parsed = PkceStateSchema.parse(payload);
        if (parsed.state !== state) {
          throw new Error("State mismatch");
        }
        verifier = parsed.code_verifier;
      } catch {
        metrics.authFailuresTotal.inc({ status: "401", error_class: "OIDC_INVALID_PKCE_STATE" });
        return reply.code(401).send({ error: "Invalid or expired OIDC PKCE state" });
      }

      if (!isOidcLoginConfigured(config)) {
        return reply.code(501).send({ error: "OIDC token endpoint is not configured" });
      }

      const tokenRes = await fetch(config.OIDC_TOKEN_INTERNAL_URL!, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: buildOidcTokenExchangeParams({
          clientId: config.OIDC_CLIENT_ID!,
          clientSecret: config.OIDC_CLIENT_SECRET,
          redirectUri: config.OIDC_REDIRECT_URI,
          code,
          codeVerifier: verifier,
        }),
      });
      if (!tokenRes.ok) {
        metrics.authFailuresTotal.inc({ status: "401", error_class: "OIDC_TOKEN_EXCHANGE_FAILED" });
        return reply.code(401).send({ error: "OIDC authorization code exchange failed" });
      }

      const tokenJson = (await tokenRes.json()) as { id_token?: string };
      if (!tokenJson.id_token) {
        metrics.authFailuresTotal.inc({ status: "401", error_class: "OIDC_NO_ID_TOKEN" });
        return reply.code(401).send({ error: "OIDC provider did not return an id_token" });
      }

      try {
        const session = await verifyIdTokenAndEstablishSession(tokenJson.id_token);
        if (!session) {
          metrics.authFailuresTotal.inc({ status: "403", error_class: "OIDC_UNKNOWN_USER" });
          return reply.code(403).send({ error: "Authenticated OIDC user is not provisioned in Chronograph" });
        }

        reply.clearCookie(OIDC_PKCE_COOKIE_NAME, { path: "/v1/auth" });
        reply.setCookie(SESSION_COOKIE_NAME, session.cookieValue, {
          httpOnly: true,
          sameSite: "lax",
          secure: isSecureOrigin,
          path: "/",
          maxAge: 28_800,
        });
        return reply.redirect("/");
      } catch {
        metrics.authFailuresTotal.inc({ status: "401", error_class: "OIDC_INVALID_ID_TOKEN" });
        return reply.code(401).send({ error: "OIDC id_token verification failed" });
      }
    },
  );

  // Direct Cognito USER_PASSWORD_AUTH fallback (verifies returned IdToken via JWKS)
  const handlePasswordLogin = async (
    req: Parameters<typeof validateCsrfHeaders>[0],
    reply: {
      code: (n: number) => { send: (body: unknown) => unknown };
      setCookie: (name: string, val: string, opts: Record<string, unknown>) => unknown;
    },
  ) => {
    if (!validateCsrfHeaders(req, config.WEBAUTHN_ORIGIN)) {
      metrics.authFailuresTotal.inc({ status: "403", error_class: "CSRF_REJECTED" });
      return reply.code(403).send({ error: "CSRF validation failed (Origin/Sec-Fetch-Site mismatch)" });
    }
    const parsed = PasswordLoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid login body", issues: parsed.error.issues });
    }
    if (!isPasswordLoginConfigured(config)) {
      return reply.code(501).send({ error: "Cognito password login is not configured" });
    }

    const res = await fetch(config.COGNITO_ENDPOINT_INTERNAL_URL!, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "AWSCognitoIdentityProviderService.InitiateAuth",
      },
      body: JSON.stringify(
        buildCognitoPasswordAuthBody({
          clientId: config.OIDC_CLIENT_ID!,
          clientSecret: config.OIDC_CLIENT_SECRET,
          email: parsed.data.email,
          password: parsed.data.password,
        }),
      ),
    });
    if (!res.ok) {
      metrics.authFailuresTotal.inc({ status: "401", error_class: "COGNITO_LOGIN_FAILED" });
      return reply.code(401).send({ error: "Invalid email or password" });
    }

    const data = (await res.json()) as { AuthenticationResult?: { IdToken?: string } };
    const idToken = data.AuthenticationResult?.IdToken;
    if (!idToken) {
      return reply.code(401).send({ error: "Cognito did not return an IdToken" });
    }

    try {
      const session = await verifyIdTokenAndEstablishSession(idToken);
      if (!session) {
        return reply.code(403).send({ error: "User is not provisioned in Chronograph" });
      }
      reply.setCookie(SESSION_COOKIE_NAME, session.cookieValue, {
        httpOnly: true,
        sameSite: "lax",
        secure: isSecureOrigin,
        path: "/",
        maxAge: 28_800,
      });
      return {
        authenticated: true,
        userId: session.userId,
        tenantId: session.tenantId,
        email: session.email,
      };
    } catch {
      metrics.authFailuresTotal.inc({ status: "401", error_class: "OIDC_INVALID_ID_TOKEN" });
      return reply.code(401).send({ error: "IdToken verification failed" });
    }
  };

  app.post("/v1/auth/login", handlePasswordLogin);
  app.post("/v1/auth/login/password", handlePasswordLogin);

  app.post("/v1/auth/logout", async (req, reply) => {
    if (!validateCsrfHeaders(req, config.WEBAUTHN_ORIGIN)) {
      metrics.authFailuresTotal.inc({ status: "403", error_class: "CSRF_REJECTED" });
      return reply.code(403).send({ error: "CSRF validation failed (Origin/Sec-Fetch-Site mismatch)" });
    }
    reply.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
    return { ok: true };
  });

  app.get("/v1/auth/me", async (req, reply) => {
    const principal = await enforcePrincipal(resolvePrincipal, req, reply);
    if (!principal) return;
    return {
      authenticated: true,
      userId: principal.userId,
      tenantId: principal.tenantId,
      actorId: principal.actorId,
      email: principal.email,
      roles: principal.roles,
      authMethod: principal.authMethod,
    };
  });
}
