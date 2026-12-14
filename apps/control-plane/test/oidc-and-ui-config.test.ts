import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { SignJWT } from "jose";
import type pg from "pg";
import { loadConfig } from "../src/config.js";
import { OIDC_PKCE_COOKIE_NAME } from "../src/plugins/csrf-rbac.js";
import { buildOidcTokenExchangeParams, computeCognitoSecretHash } from "../src/routes/oidc.js";
import { buildControlPlaneServer } from "../src/server.js";

interface CognitoInitiateAuthBody {
  AuthFlow: string;
  ClientId: string;
  AuthParameters: Record<string, string>;
}

function makeStubPool(): pg.Pool {
  return {
    query: vi.fn(),
    connect: vi.fn(),
    end: vi.fn(),
  } as unknown as pg.Pool;
}

async function withTestServer<T>(
  envOverrides: NodeJS.ProcessEnv,
  fn: (app: FastifyInstance) => Promise<T>,
): Promise<T> {
  const built = await buildControlPlaneServer({
    apiPool: makeStubPool(),
    config: loadConfig({
      PORT: "0",
      DATABASE_URL_API: "postgres://u:p@localhost:5432/db",
      CHRONOGRAPH_SESSION_SECRET: "oidc-test-session-secret-0123456789abcdef",
      LOG_LEVEL: "silent",
      ...envOverrides,
    }),
  });
  try {
    return await fn(built.app);
  } finally {
    await built.app.close();
  }
}

describe("OIDC client_secret token exchange & /v1/ui-config flags", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads safe production defaults for ENABLE_DEMO_MODE, ENABLE_DEMO_CHAOS, OIDC_PROVIDER_NAME, and OIDC_CLIENT_SECRET", () => {
    const cfg = loadConfig({ DATABASE_URL_API: "postgres://u:p@localhost:5432/db" });
    expect(cfg.ENABLE_DEMO_MODE).toBe(false);
    expect(cfg.ENABLE_DEMO_CHAOS).toBe(false);
    expect(cfg.OIDC_PROVIDER_NAME).toBe("SSO");
    expect(cfg.OIDC_CLIENT_SECRET).toBeUndefined();

    const custom = loadConfig({
      DATABASE_URL_API: "postgres://u:p@localhost:5432/db",
      ENABLE_DEMO_MODE: "true",
      ENABLE_DEMO_CHAOS: "true",
      OIDC_PROVIDER_NAME: "Okta",
      OIDC_CLIENT_SECRET: "top-secret-client",
    });
    expect(custom.ENABLE_DEMO_MODE).toBe(true);
    expect(custom.ENABLE_DEMO_CHAOS).toBe(true);
    expect(custom.OIDC_PROVIDER_NAME).toBe("Okta");
    expect(custom.OIDC_CLIENT_SECRET).toBe("top-secret-client");
  });

  it("includes client_secret in OIDC token exchange params only when configured", () => {
    const pkceOnly = buildOidcTokenExchangeParams({
      clientId: "chronograph-console",
      redirectUri: "http://localhost:8080/v1/auth/callback",
      code: "auth-code-1",
      codeVerifier: "verifier-1",
    });
    expect(pkceOnly.get("grant_type")).toBe("authorization_code");
    expect(pkceOnly.get("client_id")).toBe("chronograph-console");
    expect(pkceOnly.get("code")).toBe("auth-code-1");
    expect(pkceOnly.get("code_verifier")).toBe("verifier-1");
    expect(pkceOnly.has("client_secret")).toBe(false);

    const confidential = buildOidcTokenExchangeParams({
      clientId: "chronograph-console",
      clientSecret: "dex-client-secret",
      redirectUri: "http://localhost:8080/v1/auth/callback",
      code: "auth-code-2",
      codeVerifier: "verifier-2",
    });
    expect(confidential.get("client_secret")).toBe("dex-client-secret");
  });

  it("exposes accurate /v1/ui-config flags and keeps /v1/auth/login consistent on partial OIDC configs", async () => {
    await withTestServer({}, async (app) => {
      const res = await app.inject({ method: "GET", url: "/v1/ui-config" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        authMode: "dev",
        demoMode: false,
        oidcEnabled: false,
        oidcProviderName: "SSO",
        passwordLoginEnabled: false,
        demoChaosEnabled: false,
        jaegerUiUrl: "http://localhost:16686",
      });
    });

    // Partial OIDC config (missing JWKS/token URL) MUST report oidcEnabled=false AND 501 on /v1/auth/login
    await withTestServer(
      {
        CHRONOGRAPH_AUTH_MODE: "oidc",
        OIDC_ISSUER_EXTERNAL: "http://localhost:5556/dex",
        OIDC_CLIENT_ID: "chronograph-console",
      },
      async (app) => {
        const uiRes = await app.inject({ method: "GET", url: "/v1/ui-config" });
        expect(uiRes.json()).toMatchObject({ oidcEnabled: false, passwordLoginEnabled: false });

        const loginRes = await app.inject({ method: "GET", url: "/v1/auth/login" });
        expect(loginRes.statusCode).toBe(501);
      },
    );

    await withTestServer(
      {
        CHRONOGRAPH_AUTH_MODE: "oidc",
        OIDC_ISSUER_EXTERNAL: "http://localhost:5556/dex",
        OIDC_JWKS_INTERNAL_URL: "http://dex:5556/dex/keys",
        OIDC_TOKEN_INTERNAL_URL: "http://dex:5556/dex/token",
        OIDC_CLIENT_ID: "chronograph-console",
        OIDC_PROVIDER_NAME: "Dex SSO",
      },
      async (app) => {
        const res = await app.inject({ method: "GET", url: "/v1/ui-config" });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({
          authMode: "oidc",
          demoMode: false,
          oidcEnabled: true,
          oidcProviderName: "Dex SSO",
          passwordLoginEnabled: false,
          demoChaosEnabled: false,
          jaegerUiUrl: "http://localhost:16686",
        });
      },
    );

    await withTestServer(
      {
        CHRONOGRAPH_AUTH_MODE: "oidc",
        OIDC_ISSUER_EXTERNAL: "http://localhost:4566/pool",
        OIDC_JWKS_INTERNAL_URL: "http://floci:4566/pool/.well-known/jwks.json",
        OIDC_TOKEN_INTERNAL_URL: "http://floci:4566/cognito-idp/oauth2/token",
        COGNITO_ENDPOINT_INTERNAL_URL: "http://floci:4566",
        OIDC_CLIENT_ID: "floci-client",
        ENABLE_DEMO_MODE: "true",
        ENABLE_DEMO_CHAOS: "true",
      },
      async (app) => {
        const res = await app.inject({ method: "GET", url: "/v1/ui-config" });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({
          authMode: "oidc",
          demoMode: true,
          oidcEnabled: true,
          oidcProviderName: "SSO",
          passwordLoginEnabled: true,
          demoChaosEnabled: true,
        });
      },
    );
  });

  it("sends client_secret on /v1/auth/callback token exchange when OIDC_CLIENT_SECRET is set and omits it when unset", async () => {
    const sessionSecret = "test-oidc-callback-session-secret-0123456789";
    const sessionSecretBytes = new TextEncoder().encode(sessionSecret);
    const makePkceCookie = async (state: string, codeVerifier: string) => {
      const token = await new SignJWT({ state, code_verifier: codeVerifier })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(sessionSecretBytes);
      return `${OIDC_PKCE_COOKIE_NAME}=${token}`;
    };

    const runCallback = async (clientSecret?: string) => {
      const capturedBodies: URLSearchParams[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: unknown, init?: RequestInit) => {
          if (init?.body instanceof URLSearchParams) {
            capturedBodies.push(init.body);
          } else if (typeof init?.body === "string") {
            capturedBodies.push(new URLSearchParams(init.body));
          }
          return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
        }),
      );

      return withTestServer(
        {
          CHRONOGRAPH_AUTH_MODE: "oidc",
          CHRONOGRAPH_SESSION_SECRET: sessionSecret,
          OIDC_ISSUER_EXTERNAL: "http://localhost:5556/dex",
          OIDC_JWKS_INTERNAL_URL: "http://dex:5556/dex/keys",
          OIDC_TOKEN_INTERNAL_URL: "http://dex:5556/dex/token",
          OIDC_CLIENT_ID: "chronograph-console",
          ...(clientSecret ? { OIDC_CLIENT_SECRET: clientSecret } : {}),
        },
        async (app) => {
          const cookie = await makePkceCookie("st-123", "ver-456");
          const res = await app.inject({
            method: "GET",
            url: "/v1/auth/callback?code=cb-code&state=st-123",
            headers: { cookie },
          });
          expect(res.statusCode).toBe(401);
          expect(capturedBodies).toHaveLength(1);
          return capturedBodies[0]!;
        },
      );
    };

    const withSecret = await runCallback("confidential-secret-xyz");
    expect(withSecret.get("client_id")).toBe("chronograph-console");
    expect(withSecret.get("code")).toBe("cb-code");
    expect(withSecret.get("code_verifier")).toBe("ver-456");
    expect(withSecret.get("client_secret")).toBe("confidential-secret-xyz");

    const pkceOnly = await runCallback(undefined);
    expect(pkceOnly.get("client_id")).toBe("chronograph-console");
    expect(pkceOnly.get("code_verifier")).toBe("ver-456");
    expect(pkceOnly.has("client_secret")).toBe(false);
  });

  it("includes Cognito SECRET_HASH on POST /v1/auth/login when OIDC_CLIENT_SECRET is set and omits it when unset", async () => {
    const runPasswordLogin = async (clientSecret?: string) => {
      const capturedBodies: CognitoInitiateAuthBody[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: unknown, init?: RequestInit) => {
          if (typeof init?.body === "string") {
            capturedBodies.push(JSON.parse(init.body) as CognitoInitiateAuthBody);
          }
          return new Response(JSON.stringify({ message: "NotAuthorizedException" }), {
            status: 400,
          });
        }),
      );

      return withTestServer(
        {
          CHRONOGRAPH_AUTH_MODE: "oidc",
          OIDC_ISSUER_EXTERNAL: "http://localhost:4566/pool",
          OIDC_JWKS_INTERNAL_URL: "http://floci:4566/pool/.well-known/jwks.json",
          OIDC_TOKEN_INTERNAL_URL: "http://floci:4566/cognito-idp/oauth2/token",
          COGNITO_ENDPOINT_INTERNAL_URL: "http://floci:4566",
          OIDC_CLIENT_ID: "cognito-app-client",
          ...(clientSecret ? { OIDC_CLIENT_SECRET: clientSecret } : {}),
          WEBAUTHN_ORIGIN: "http://localhost:8080",
        },
        async (app) => {
          const res = await app.inject({
            method: "POST",
            url: "/v1/auth/login",
            headers: {
              origin: "http://localhost:8080",
              "sec-fetch-site": "same-origin",
            },
            payload: {
              email: "alice@example.com",
              password: "CorrectPassword123!",
            },
          });
          expect(res.statusCode).toBe(401);
          expect(capturedBodies).toHaveLength(1);
          return capturedBodies[0]!;
        },
      );
    };

    const confidential = await runPasswordLogin("cognito-client-secret");
    expect(confidential.AuthFlow).toBe("USER_PASSWORD_AUTH");
    expect(confidential.ClientId).toBe("cognito-app-client");
    expect(confidential.AuthParameters.USERNAME).toBe("alice@example.com");
    expect(confidential.AuthParameters.PASSWORD).toBe("CorrectPassword123!");
    expect(confidential.AuthParameters.SECRET_HASH).toBe(
      computeCognitoSecretHash("alice@example.com", "cognito-app-client", "cognito-client-secret"),
    );

    const publicClient = await runPasswordLogin(undefined);
    expect(publicClient.AuthParameters.SECRET_HASH).toBeUndefined();
  });
});
