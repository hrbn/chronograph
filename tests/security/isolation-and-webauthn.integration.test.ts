import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import {
  buildControlPlaneServer,
  createWorkerJwtIssuer,
  hashWorkerSecret,
  loadConfig,
  SESSION_COOKIE_NAME,
  signSessionToken,
} from "@hrbn/chronograph-control-plane";
import {
  claimTaskBatch,
  completeWorkflowTurn,
  createPgPool,
  listRunEvents,
  resolveApprovalDecision,
  runMigrations,
  withTenantTx,
} from "@hrbn/chronograph-db";
import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";
import { ChronographClient, defineWorkflow } from "@hrbn/chronograph-sdk";
import { createClientCredentialsAuthProvider } from "@hrbn/chronograph-worker";
import { z } from "zod";

function withRole(connUri: string, role: string, password: string): string {
  const url = new URL(connUri);
  url.username = role;
  url.password = password;
  return url.toString();
}

function encodeCborBstr(buf: Buffer): Buffer {
  if (buf.length < 24) {
    return Buffer.concat([Buffer.from([0x40 | buf.length]), buf]);
  }
  if (buf.length <= 0xff) {
    return Buffer.concat([Buffer.from([0x58, buf.length]), buf]);
  }
  const hdr = Buffer.alloc(3);
  hdr[0] = 0x59;
  hdr.writeUInt16BE(buf.length, 1);
  return Buffer.concat([hdr, buf]);
}

function encodeCborTstr(str: string): Buffer {
  const b = Buffer.from(str, "utf8");
  return Buffer.concat([Buffer.from([0x60 | b.length]), b]);
}

function encodeCoseEs256Key(x: Buffer, y: Buffer): Buffer {
  // Definite-length CBOR map (5 entries): { 1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y }
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]),
    encodeCborBstr(x),
    Buffer.from([0x22]),
    encodeCborBstr(y),
  ]);
}

function encodeNoneAttestationObject(authData: Buffer): Buffer {
  // Definite-length CBOR map (3 entries): { "fmt": "none", "attStmt": {}, "authData": bstr }
  return Buffer.concat([
    Buffer.from([0xa3]),
    encodeCborTstr("fmt"),
    encodeCborTstr("none"),
    encodeCborTstr("attStmt"),
    Buffer.from([0xa0]),
    encodeCborTstr("authData"),
    encodeCborBstr(authData),
  ]);
}

/**
 * Real software WebAuthn ECDSA P-256 authenticator for zero-mock cryptographic verification
 * against @simplewebauthn/server v13+.
 */
class SoftwarePasskeyAuthenticator {
  readonly credentialIdBuf: Buffer;
  readonly credentialId: string;
  readonly privateKey;
  readonly cosePublicKey: Buffer;
  signCount: number;

  constructor(initialSignCount = 0) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.privateKey = privateKey;
    this.credentialIdBuf = randomBytes(32);
    this.credentialId = this.credentialIdBuf.toString("base64url");
    this.signCount = initialSignCount;

    const jwk = publicKey.export({ format: "jwk" });
    const x = Buffer.from(jwk.x!, "base64url");
    const y = Buffer.from(jwk.y!, "base64url");
    this.cosePublicKey = encodeCoseEs256Key(x, y);
  }

  createRegistrationResponse(opts: { challenge: string; rpId: string; origin: string }) {
    const rpIdHash = createHash("sha256").update(opts.rpId, "utf8").digest();
    // Flags: UP (0x01) | UV (0x04) | BE (0x08) | BS (0x10) | AT (0x40) = 0x5d
    const flags = Buffer.from([0x5d]);
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(this.signCount, 0);
    const aaguid = Buffer.alloc(16, 0);
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(this.credentialIdBuf.length, 0);

    const authData = Buffer.concat([
      rpIdHash,
      flags,
      counterBuf,
      aaguid,
      credIdLen,
      this.credentialIdBuf,
      this.cosePublicKey,
    ]);
    const attestationObject = encodeNoneAttestationObject(authData);
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: "webauthn.create",
        challenge: opts.challenge,
        origin: opts.origin,
        crossOrigin: false,
      }),
      "utf8",
    );

    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: "public-key",
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        attestationObject: attestationObject.toString("base64url"),
        transports: ["internal"],
      },
      clientExtensionResults: {},
    };
  }

  createAssertionResponse(opts: {
    challenge: string;
    rpId: string;
    origin: string;
    signCountOverride?: number;
  }) {
    const count = opts.signCountOverride ?? this.signCount;
    const rpIdHash = createHash("sha256").update(opts.rpId, "utf8").digest();
    // Flags: UP (0x01) | UV (0x04) | BE (0x08) | BS (0x10) = 0x1d
    const flags = Buffer.from([0x1d]);
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(count, 0);
    const authenticatorData = Buffer.concat([rpIdHash, flags, counterBuf]);

    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: opts.challenge,
        origin: opts.origin,
        crossOrigin: false,
      }),
      "utf8",
    );
    const clientDataHash = createHash("sha256").update(clientDataJSON).digest();
    const signedData = Buffer.concat([authenticatorData, clientDataHash]);
    const signer = createSign("SHA256");
    signer.update(signedData);
    const signature = signer.sign(this.privateKey);

    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: "public-key",
      response: {
        authenticatorData: authenticatorData.toString("base64url"),
        clientDataJSON: clientDataJSON.toString("base64url"),
        signature: signature.toString("base64url"),
      },
      clientExtensionResults: {},
    };
  }
}

describe("Negative Security Suite: Tenant RLS, Ed25519 Queue/Mode Scoping, CSRF & WebAuthn Step-Up", () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: pg.Pool;
  let apiPool: pg.Pool;
  let app: FastifyInstance;
  let jwtIssuer: Awaited<ReturnType<typeof buildControlPlaneServer>>["jwtIssuer"];
  let baseUrl: string;

  const SESSION_SECRET = "security-suite-session-secret-0123456789";
  const ORIGIN = "http://localhost:8080";
  const RP_ID = "localhost";

  let tenantA: string;
  let tenantB: string;
  let approverUserA: string;
  let viewerUserA: string;
  let adminUserB: string;

  let cookieApproverA: string;
  let cookieViewerA: string;
  let cookieAdminB: string;

  let prevPrivatePem: string;
  let prevPublicPem: string;
  let activePrivatePem: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const baseConn = container.getConnectionUri();
    adminPool = createPgPool(baseConn, 5);
    await runMigrations(adminPool);
    await adminPool.query("ALTER ROLE chronograph_api WITH LOGIN PASSWORD 'api_pass'");
    apiPool = createPgPool(withRole(baseConn, "chronograph_api", "api_pass"), 10);

    // Generate two Ed25519 keypairs to verify active + previous JWKS rotation overlap
    const prevPair = generateKeyPairSync("ed25519");
    const activePair = generateKeyPairSync("ed25519");
    prevPrivatePem = prevPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    prevPublicPem = prevPair.publicKey.export({ type: "spki", format: "pem" }).toString();
    activePrivatePem = activePair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    // Seed Tenant A and Tenant B
    tenantA = (
      await adminPool.query<{ id: string }>(
        "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('tenant-a', 'sec-a') RETURNING id",
      )
    ).rows[0]!.id;
    tenantB = (
      await adminPool.query<{ id: string }>(
        "INSERT INTO chronograph.tenants (slug, webhook_secret) VALUES ('tenant-b', 'sec-b') RETURNING id",
      )
    ).rows[0]!.id;

    // Seed Users & RBAC memberships
    approverUserA = (
      await adminPool.query<{ id: string }>(
        "INSERT INTO chronograph.users (tenant_id, oidc_sub, email) VALUES ($1, 'sub-approver-a', 'approver@a.local') RETURNING id",
        [tenantA],
      )
    ).rows[0]!.id;
    viewerUserA = (
      await adminPool.query<{ id: string }>(
        "INSERT INTO chronograph.users (tenant_id, oidc_sub, email) VALUES ($1, 'sub-viewer-a', 'viewer@a.local') RETURNING id",
        [tenantA],
      )
    ).rows[0]!.id;
    adminUserB = (
      await adminPool.query<{ id: string }>(
        "INSERT INTO chronograph.users (tenant_id, oidc_sub, email) VALUES ($1, 'sub-admin-b', 'admin@b.local') RETURNING id",
        [tenantB],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO chronograph.tenant_memberships (user_id, tenant_id, role) VALUES
         ($1, $2, 'finance_approver'),
         ($1, $2, 'operator'),
         ($3, $2, 'viewer'),
         ($4, $5, 'tenant_admin')`,
      [approverUserA, tenantA, viewerUserA, adminUserB, tenantB],
    );

    // Seed worker_clients: queue-a (live) and queue-a (shadow)
    await adminPool.query(
      `INSERT INTO chronograph.worker_clients (client_id, tenant_id, namespace, secret_hash, allowed_queues, allowed_queue_mode) VALUES
         ('worker-live-qa', $1, 'default', $2, ARRAY['queue-a'], 'live'),
         ('worker-shadow-qa', $1, 'default', $3, ARRAY['queue-a'], 'shadow')`,
      [tenantA, hashWorkerSecret("secret-live-qa"), hashWorkerSecret("secret-shadow-qa")],
    );

    cookieApproverA = `${SESSION_COOKIE_NAME}=${await signSessionToken(SESSION_SECRET, {
      oidcSub: "sub-approver-a",
      userId: approverUserA,
      tenantId: tenantA,
      email: "approver@a.local",
    })}`;
    cookieViewerA = `${SESSION_COOKIE_NAME}=${await signSessionToken(SESSION_SECRET, {
      oidcSub: "sub-viewer-a",
      userId: viewerUserA,
      tenantId: tenantA,
      email: "viewer@a.local",
    })}`;
    cookieAdminB = `${SESSION_COOKIE_NAME}=${await signSessionToken(SESSION_SECRET, {
      oidcSub: "sub-admin-b",
      userId: adminUserB,
      tenantId: tenantB,
      email: "admin@b.local",
    })}`;

    const built = await buildControlPlaneServer({
      config: loadConfig({
        PORT: "0",
        HOST: "127.0.0.1",
        DATABASE_URL_API: withRole(baseConn, "chronograph_api", "api_pass"),
        CHRONOGRAPH_AUTH_MODE: "oidc",
        CHRONOGRAPH_SESSION_SECRET: SESSION_SECRET,
        CHRONOGRAPH_JWT_ACTIVE_KEY: activePrivatePem,
        CHRONOGRAPH_JWT_ACTIVE_KID: "kid-active-2",
        CHRONOGRAPH_JWT_PREVIOUS_PUBLIC_KEY: prevPublicPem,
        CHRONOGRAPH_JWT_PREVIOUS_KID: "kid-prev-1",
        WEBAUTHN_RP_ID: RP_ID,
        WEBAUTHN_ORIGIN: ORIGIN,
        LOG_LEVEL: "silent",
      }),
      apiPool,
    });
    app = built.app;
    jwtIssuer = built.jwtIssuer;
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await apiPool?.end();
    await adminPool?.end();
    await container?.stop();
  });

  it("enforces cross-tenant RLS isolation, RBAC matrix, and strict Origin/Sec-Fetch-Site CSRF protection", async () => {
    // 1. Unauthenticated request rejected with 401 in oidc mode
    const unauth = await app.inject({ method: "GET", url: "/v1/runs" });
    expect(unauth.statusCode).toBe(401);

    // 2. CSRF protection: cross-origin POST with valid session cookie -> 403
    const csrfBadOrigin = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: {
        cookie: cookieApproverA,
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
      payload: { workflowName: "vendor-payout", queueName: "queue-a", input: {} },
    });
    expect(csrfBadOrigin.statusCode).toBe(403);

    // 3. RBAC: viewer cannot start runs (requires operator/tenant_admin) -> 403
    const viewerCreate = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: {
        cookie: cookieViewerA,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      payload: { workflowName: "vendor-payout", queueName: "queue-a", input: {} },
    });
    expect(viewerCreate.statusCode).toBe(403);

    // 4. Tenant B admin creates a run
    const createB = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: {
        cookie: cookieAdminB,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      payload: {
        workflowName: "vendor-payout",
        workflowId: "wf-tenant-b-secret",
        queueName: "queue-b",
        input: { secret: "tenant-b-only" },
      },
    });
    expect(createB.statusCode).toBe(201);
    const { runId: runIdB } = createB.json<{ runId: string }>();

    // 5. Cross-tenant isolation: Tenant A CANNOT read, list, inspect events, or cancel Tenant B's run
    const crossGet = await app.inject({
      method: "GET",
      url: `/v1/runs/${runIdB}`,
      headers: { cookie: cookieApproverA },
    });
    expect(crossGet.statusCode).toBe(404);

    const crossEvents = await app.inject({
      method: "GET",
      url: `/v1/runs/${runIdB}/events`,
      headers: { cookie: cookieApproverA },
    });
    expect(crossEvents.statusCode).toBe(404);

    const crossCancel = await app.inject({
      method: "POST",
      url: `/v1/runs/${runIdB}/cancel`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { reason: "Cross-tenant attack" },
    });
    expect(crossCancel.statusCode).toBe(404);

    const listA = await app.inject({
      method: "GET",
      url: "/v1/runs",
      headers: { cookie: cookieApproverA },
    });
    expect(listA.statusCode).toBe(200);
    expect(listA.json<{ runs: Array<{ id: string }> }>().runs.some((r) => r.id === runIdB)).toBe(
      false,
    );
  });

  it("enforces Ed25519 JWKS worker queue scoping, live-vs-shadow isolation, and dual-key rotation overlap", async () => {
    // 1. /.well-known/jwks.json exposes both active and previous Ed25519 keys
    const jwksRes = await app.inject({ method: "GET", url: "/.well-known/jwks.json" });
    expect(jwksRes.statusCode).toBe(200);
    const jwks = jwksRes.json<{ keys: Array<{ kid: string; alg: string }> }>();
    expect(jwks.keys.map((k) => k.kid).sort()).toEqual(["kid-active-2", "kid-prev-1"]);

    // 2. Invalid worker credentials rejected with 401
    const badCreds = await app.inject({
      method: "POST",
      url: "/v1/worker/auth/token",
      payload: { clientId: "worker-live-qa", clientSecret: "wrong-secret" },
    });
    expect(badCreds.statusCode).toBe(401);

    // 3. Valid client credentials exchange via Worker client-credentials provider
    const provider = createClientCredentialsAuthProvider({
      baseUrl,
      clientId: "worker-live-qa",
      clientSecret: "secret-live-qa",
      workerBuildId: "sec-build-1",
    });
    const liveHeaders = await provider.getHeaders();
    provider.stop();
    expect(liveHeaders.authorization).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    // 4. queue-a JWT rejected with 403 when trying to claim queue-b
    const wrongQueue = await app.inject({
      method: "POST",
      url: "/v1/worker/tasks/claim",
      headers: liveHeaders,
      payload: {
        queueName: "queue-b",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 5_000,
        waitMs: 0,
        workerId: "w-live",
      },
    });
    expect(wrongQueue.statusCode).toBe(403);

    // 5. Enqueue a live run on queue-a: shadow JWT must NOT claim it, live JWT CAN claim it
    const startLive = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: {
        workflowName: "vendor-payout",
        workflowId: "wf-live-only-1",
        queueName: "queue-a",
        input: { amount: 100 },
      },
    });
    expect(startLive.statusCode).toBe(201);

    const shadowTokenRes = await app.inject({
      method: "POST",
      url: "/v1/worker/auth/token",
      payload: { clientId: "worker-shadow-qa", clientSecret: "secret-shadow-qa" },
    });
    expect(shadowTokenRes.statusCode).toBe(200);
    const shadowJwt = shadowTokenRes.json<{ accessToken: string }>().accessToken;

    const shadowClaim = await app.inject({
      method: "POST",
      url: "/v1/worker/tasks/claim",
      headers: { authorization: `Bearer ${shadowJwt}` },
      payload: {
        queueName: "queue-a",
        taskType: "WORKFLOW_TURN",
        limit: 5,
        leaseDurationMs: 5_000,
        waitMs: 0,
        workerId: "w-shadow",
      },
    });
    expect(shadowClaim.statusCode).toBe(200);
    expect(shadowClaim.json<{ tasks: unknown[] }>().tasks).toHaveLength(0);

    // 6. Dual-key rotation: JWT signed by previous Ed25519 key (kid-prev-1) is still accepted!
    const prevIssuer = await createWorkerJwtIssuer({
      activePrivateKeyPem: prevPrivatePem,
      activeKid: "kid-prev-1",
    });
    const prevSigned = await prevIssuer.signWorkerToken({
      sub: "worker-client:worker-live-qa",
      tenantId: tenantA,
      namespace: "default",
      queues: ["queue-a"],
      queueMode: "live",
      workerBuildId: "prev-build",
    });

    const prevKeyClaim = await app.inject({
      method: "POST",
      url: "/v1/worker/tasks/claim",
      headers: { authorization: `Bearer ${prevSigned.accessToken}` },
      payload: {
        queueName: "queue-a",
        taskType: "WORKFLOW_TURN",
        limit: 5,
        leaseDurationMs: 5_000,
        waitMs: 0,
        workerId: "w-rotated",
      },
    });
    expect(prevKeyClaim.statusCode).toBe(200);
    expect(prevKeyClaim.json<{ tasks: unknown[] }>().tasks.length).toBeGreaterThanOrEqual(1);
  });

  it("enforces WebAuthn Passkey decision/payload binding, replay protection, role checks, synced passkeys (signCount=0), and signCount rollback detection", async () => {
    // 1. Register a real P-256 synced Passkey (signCount = 0) for approverUserA
    const passkey = new SoftwarePasskeyAuthenticator(0);
    const regOptsRes = await app.inject({
      method: "POST",
      url: "/v1/auth/webauthn/register/options",
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: {},
    });
    expect(regOptsRes.statusCode).toBe(200);
    const { challengeId: regChallengeId, options: regOptions } = regOptsRes.json<{
      challengeId: string;
      options: { challenge: string };
    }>();

    const regResponse = passkey.createRegistrationResponse({
      challenge: regOptions.challenge,
      rpId: RP_ID,
      origin: ORIGIN,
    });
    const regVerifyRes = await app.inject({
      method: "POST",
      url: "/v1/auth/webauthn/register/verify",
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { challengeId: regChallengeId, response: regResponse },
    });
    if (regVerifyRes.statusCode !== 201) {
      throw new Error(`Registration verify failed (${regVerifyRes.statusCode}): ${regVerifyRes.body}`);
    }
    expect(regVerifyRes.statusCode).toBe(201);

    // 2. Create a workflow run with a PENDING Passkey-required finance_approver approval gate
    const startRes = await adminPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'vendor-payout', 'wf-webauthn-1', 'q-wa', 'idem-wa-1', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(defaultPayloadCodec.encode({ invoiceId: "inv-wa-1" }))],
    );
    const runId = startRes.rows[0]!.run_id;

    const [turn] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-wa",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-wa",
      }),
    );

    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, turn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn!.fenceToken,
        expectedLastSeq: turn!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "REQUEST_APPROVAL",
            commandId: "root/appr:0:wire-transfer",
            approvalKey: "wire-transfer",
            requiredRole: "finance_approver",
            requirePasskey: true,
            payload: { invoiceId: "inv-wa-1", amountCents: 250_000, iban: "DE89370400440532013000" },
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ],
      }),
    );

    const approvalId = (
      await adminPool.query<{ id: string }>(
        "SELECT id FROM chronograph.approval_requests WHERE run_id = $1",
        [runId],
      )
    ).rows[0]!.id;

    // 3. Cross-tenant approval access denied (404 under RLS)
    const crossAppr = await app.inject({
      method: "GET",
      url: `/v1/approvals/${approvalId}`,
      headers: { cookie: cookieAdminB },
    });
    expect(crossAppr.statusCode).toBe(404);

    // 4. Missing required role (viewerUserA) denied with 403
    const missingRole = await app.inject({
      method: "POST",
      url: `/v1/approvals/${approvalId}/challenge`,
      headers: { cookie: cookieViewerA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { decision: "APPROVED" },
    });
    expect(missingRole.statusCode).toBe(403);

    // 5. Tampered decision (challenge issued for APPROVED, submitted as REJECTED) -> 401
    const ch1Res = await app.inject({
      method: "POST",
      url: `/v1/approvals/${approvalId}/challenge`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { decision: "APPROVED" },
    });
    expect(ch1Res.statusCode).toBe(200);
    const ch1 = ch1Res.json<{ challengeId: string; options: { challenge: string } }>();
    const assertion1 = passkey.createAssertionResponse({
      challenge: ch1.options.challenge,
      rpId: RP_ID,
      origin: ORIGIN,
    });

    const tamperedDecision = await app.inject({
      method: "POST",
      url: `/v1/approvals/${approvalId}/decide`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: {
        decision: "REJECTED",
        challengeId: ch1.challengeId,
        assertion: assertion1,
      },
    });
    expect(tamperedDecision.statusCode).toBe(401);

    // 6. Replayed challenge (ch1 was already atomically consumed above!) -> 401
    const replayed = await app.inject({
      method: "POST",
      url: `/v1/approvals/${approvalId}/decide`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: {
        decision: "APPROVED",
        challengeId: ch1.challengeId,
        assertion: assertion1,
      },
    });
    expect(replayed.statusCode).toBe(401);

    // 7. Tampered payload_digest / wrong signed challenge -> 401
    const ch2Res = await app.inject({
      method: "POST",
      url: `/v1/approvals/${approvalId}/challenge`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { decision: "APPROVED" },
    });
    const ch2 = ch2Res.json<{ challengeId: string; options: { challenge: string } }>();
    const wrongChallengeAssertion = passkey.createAssertionResponse({
      challenge: randomBytes(32).toString("base64url"), // signed different payload digest!
      rpId: RP_ID,
      origin: ORIGIN,
    });
    const tamperedPayload = await app.inject({
      method: "POST",
      url: `/v1/approvals/${approvalId}/decide`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: {
        decision: "APPROVED",
        challengeId: ch2.challengeId,
        assertion: wrongChallengeAssertion,
      },
    });
    expect(tamperedPayload.statusCode).toBe(401);

    // 8. Valid synced Passkey (signCount = 0 -> 0) succeeds, cancels timeout timer, and writes cryptographic receipt!
    const ch3Res = await app.inject({
      method: "POST",
      url: `/v1/approvals/${approvalId}/challenge`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { decision: "APPROVED" },
    });
    expect(ch3Res.statusCode).toBe(200);
    const ch3 = ch3Res.json<{
      challengeId: string;
      payloadDigestHex: string;
      options: { challenge: string };
    }>();
    const validAssertion = passkey.createAssertionResponse({
      challenge: ch3.options.challenge,
      rpId: RP_ID,
      origin: ORIGIN,
      signCountOverride: 0,
    });
    const decideOk = await app.inject({
      method: "POST",
      url: `/v1/approvals/${approvalId}/decide`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: {
        decision: "APPROVED",
        reason: "Verified invoice & IBAN",
        challengeId: ch3.challengeId,
        assertion: validAssertion,
      },
    });
    expect(decideOk.statusCode).toBe(200);
    const decidedBody = decideOk.json<{
      ok: boolean;
      decision: string;
      receipt: {
        credentialId: string;
        decision: string;
        payloadDigest: string;
        signCount: number;
      };
    }>();
    expect(decidedBody.ok).toBe(true);
    expect(decidedBody.receipt.decision).toBe("APPROVED");
    expect(decidedBody.receipt.payloadDigest).toBe(ch3.payloadDigestHex);
    expect(decidedBody.receipt.signCount).toBe(0);

    // Verify paired timeout timer was atomically canceled and APPROVAL_RESOLVED event persisted
    const timerRows = await adminPool.query<{ canceled_at: Date | null }>(
      "SELECT canceled_at FROM chronograph.timers WHERE run_id = $1",
      [runId],
    );
    expect(timerRows.rows[0]?.canceled_at).not.toBeNull();

    const events = await withTenantTx(apiPool, tenantA, (c) => listRunEvents(c, runId));
    expect(events.some((e) => e.eventType === "APPROVAL_RESOLVED")).toBe(true);
  });

  it("enforces worker RPC queue/mode scope on /events, cross-tenant fork/signal/decide denial, logout CSRF, tenants table revoke, signCount rollback & atomic SIGN_COUNT_CONFLICT, and non-passkey approvals", async () => {
    // 1. chronograph_api must NOT have direct SELECT on chronograph.tenants
    await expect(apiPool.query("SELECT webhook_secret FROM chronograph.tenants")).rejects.toThrow(
      /permission denied/i,
    );

    // 2. POST /v1/auth/logout enforces CSRF Origin/Sec-Fetch-Site
    const badLogout = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { cookie: cookieApproverA, origin: "https://evil.example" },
    });
    expect(badLogout.statusCode).toBe(403);

    // 3. Create a run in tenantA on queue q-scope
    const startRes = await adminPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'vendor-payout', 'wf-sec-extra', 'q-scope', 'idem-sec-extra', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(defaultPayloadCodec.encode({ ok: true }))],
    );
    const runId = startRes.rows[0]!.run_id;

    // Cross-tenant POST /fork and POST /signals denied (404 under RLS)
    const crossFork = await app.inject({
      method: "POST",
      url: `/v1/runs/${runId}/fork`,
      headers: { cookie: cookieAdminB, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { forkedFromSeq: 1 },
    });
    expect(crossFork.statusCode).toBe(404);

    const crossSignal = await app.inject({
      method: "POST",
      url: `/v1/runs/${runId}/signals`,
      headers: { cookie: cookieAdminB, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { signalName: "poke", payload: { hijack: true } },
    });
    expect(crossSignal.statusCode).toBe(404);

    // 4. Worker token scoped to a DIFFERENT queue (or shadow mode) is rejected with 403 on GET /v1/worker/runs/:id/events
    const wrongQueueTok = await jwtIssuer.signWorkerToken({
      sub: "worker-other-queue",
      tenantId: tenantA,
      namespace: "default",
      queues: ["other-queue"],
      queueMode: "live",
      workerBuildId: "v1",
    });
    const wrongQueueEvents = await app.inject({
      method: "GET",
      url: `/v1/worker/runs/${runId}/events`,
      headers: { authorization: `Bearer ${wrongQueueTok.accessToken}` },
    });
    expect(wrongQueueEvents.statusCode).toBe(403);

    const shadowTok = await jwtIssuer.signWorkerToken({
      sub: "worker-shadow-peek",
      tenantId: tenantA,
      namespace: "default",
      queues: ["q-scope"],
      queueMode: "shadow",
      workerBuildId: "v1",
    });
    const shadowReadLive = await app.inject({
      method: "GET",
      url: `/v1/worker/runs/${runId}/events`,
      headers: { authorization: `Bearer ${shadowTok.accessToken}` },
    });
    expect(shadowReadLive.statusCode).toBe(403);

    // 5. Create two approvals: one non-passkey, one passkey-required for signCount rollback & atomic SIGN_COUNT_CONFLICT
    const [turn] = await withTenantTx(apiPool, tenantA, (c) =>
      claimTaskBatch(c, {
        tenantId: tenantA,
        namespace: "default",
        queueName: "q-scope",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: "w-sec",
      }),
    );
    await withTenantTx(apiPool, tenantA, (c) =>
      completeWorkflowTurn(c, turn!.id, {
        taskType: "WORKFLOW_TURN",
        fenceToken: turn!.fenceToken,
        expectedLastSeq: turn!.lastSeq,
        workerBuildId: "v1",
        outcome: "SUSPEND",
        hasRaceResolution: false,
        commands: [
          {
            type: "REQUEST_APPROVAL",
            commandId: "root/appr:0:no-pk",
            approvalKey: "no-pk",
            requiredRole: "finance_approver",
            requirePasskey: false,
            payload: { amountCents: 1_000 },
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          {
            type: "REQUEST_APPROVAL",
            commandId: "root/appr:1:rollback-test",
            approvalKey: "rollback-test",
            requiredRole: "finance_approver",
            requirePasskey: true,
            payload: { amountCents: 500_000 },
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ],
      }),
    );

    const apprs = (
      await adminPool.query<{ id: string; command_id: string }>(
        "SELECT id, command_id FROM chronograph.approval_requests WHERE run_id = $1 ORDER BY scheduled_seq ASC",
        [runId],
      )
    ).rows;
    const noPkApprovalId = apprs[0]!.id;
    const rollbackApprovalId = apprs[1]!.id;

    // Cross-tenant POST /approvals/:id/decide denied (404 under RLS)
    const crossDecide = await app.inject({
      method: "POST",
      url: `/v1/approvals/${noPkApprovalId}/decide`,
      headers: { cookie: cookieAdminB, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { decision: "APPROVED" },
    });
    expect(crossDecide.statusCode).toBe(404);

    // Non-passkey approval succeeds WITHOUT challengeId!
    const noPkOk = await app.inject({
      method: "POST",
      url: `/v1/approvals/${noPkApprovalId}/decide`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { decision: "APPROVED", reason: "Low-value fast approval" },
    });
    expect(noPkOk.statusCode).toBe(200);

    // Register a hardware authenticator with initial signCount = 5 and test rollback (signCount = 3 -> 401)
    const hwKey = new SoftwarePasskeyAuthenticator(5);
    const hwRegOpts = (
      await app.inject({
        method: "POST",
        url: "/v1/auth/webauthn/register/options",
        headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
        payload: {},
      })
    ).json<{ challengeId: string; options: { challenge: string } }>();
    const hwRegVerify = await app.inject({
      method: "POST",
      url: "/v1/auth/webauthn/register/verify",
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: {
        challengeId: hwRegOpts.challengeId,
        response: hwKey.createRegistrationResponse({
          challenge: hwRegOpts.options.challenge,
          rpId: RP_ID,
          origin: ORIGIN,
        }),
      },
    });
    expect(hwRegVerify.statusCode).toBe(201);
    const hwCredRowId = hwRegVerify.json<{ id: string }>().id;

    const chRb = (
      await app.inject({
        method: "POST",
        url: `/v1/approvals/${rollbackApprovalId}/challenge`,
        headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
        payload: { decision: "APPROVED" },
      })
    ).json<{ challengeId: string; options: { challenge: string } }>();
    const rollbackAssertion = hwKey.createAssertionResponse({
      challenge: chRb.options.challenge,
      rpId: RP_ID,
      origin: ORIGIN,
      signCountOverride: 3, // Rollback: 3 <= stored 5!
    });
    const rollbackRes = await app.inject({
      method: "POST",
      url: `/v1/approvals/${rollbackApprovalId}/decide`,
      headers: { cookie: cookieApproverA, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      payload: { decision: "APPROVED", challengeId: chRb.challengeId, assertion: rollbackAssertion },
    });
    expect(rollbackRes.statusCode).toBe(401);

    // Atomic SIGN_COUNT_CONFLICT: mismatched expectedSignCount rolls back approval_requests via SAVEPOINT
    const conflictRes = await withTenantTx(apiPool, tenantA, (c) =>
      resolveApprovalDecision(c, {
        approvalId: rollbackApprovalId,
        actorId: approverUserA,
        decision: "APPROVED",
        credentialUpdate: {
          credentialRowId: hwCredRowId,
          expectedSignCount: 999, // stale optimistic lock
          newSignCount: 1000,
        },
      }),
    );
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.conflict).toBe("SIGN_COUNT_CONFLICT");

    // Verify approval_requests.status stayed PENDING (NOT partially committed!)
    const stillPending = await adminPool.query<{ status: string }>(
      "SELECT status FROM chronograph.approval_requests WHERE id = $1",
      [rollbackApprovalId],
    );
    expect(stillPending.rows[0]?.status).toBe("PENDING");
  });

  it("authenticates ChronographClient via API keys and OAuth2 in oidc mode while enforcing RBAC, fail-closed Bearer precedence, cross-audience isolation, and human-only approvals", async () => {
    // Seed active operator API key, viewer API key, revoked API key, expired API key, and OAuth2 clients
    const opApiSecret = "opsecret0123456789abcdef";
    const opApiKey = `chg_live_opkey0000001_${opApiSecret}`;
    const viewerApiSecret = "vwsecret0123456789abcdef";
    const viewerApiKey = `chg_live_vwkey0000002_${viewerApiSecret}`;
    const revokedApiSecret = "rvsecret0123456789abcdef";
    const revokedApiKey = `chg_live_rvkey0000003_${revokedApiSecret}`;
    const expiredApiSecret = "exsecret0123456789abcdef";
    const expiredApiKey = `chg_live_exkey0000004_${expiredApiSecret}`;

    await adminPool.query(
      `INSERT INTO chronograph.api_keys (key_prefix, tenant_id, name, secret_hash, roles, expires_at, revoked_at) VALUES
         ('chg_live_opkey0000001', $1, 'op-key', $2, ARRAY['operator'], NULL, NULL),
         ('chg_live_vwkey0000002', $1, 'viewer-key', $3, ARRAY['viewer'], NULL, NULL),
         ('chg_live_rvkey0000003', $1, 'revoked-key', $4, ARRAY['operator'], NULL, now()),
         ('chg_live_exkey0000004', $1, 'expired-key', $5, ARRAY['operator'], now() - interval '5 minutes', NULL)`,
      [
        tenantA,
        hashWorkerSecret(opApiSecret),
        hashWorkerSecret(viewerApiSecret),
        hashWorkerSecret(revokedApiSecret),
        hashWorkerSecret(expiredApiSecret),
      ],
    );

    await adminPool.query(
      `INSERT INTO chronograph.oauth_clients (client_id, tenant_id, name, secret_hash, roles, revoked_at) VALUES
         ('oac_op_a', $1, 'op-oauth', $2, ARRAY['operator'], NULL),
         ('oac_viewer_a', $1, 'viewer-oauth', $3, ARRAY['viewer'], NULL),
         ('oac_revoked_a', $1, 'revoked-oauth', $4, ARRAY['operator'], now())`,
      [
        tenantA,
        hashWorkerSecret("oac-op-secret"),
        hashWorkerSecret("oac-viewer-secret"),
        hashWorkerSecret("oac-revoked-secret"),
      ],
    );

    const testWf = defineWorkflow({
      name: "service-auth-wf",
      queue: "queue-a",
      input: z.object({ orderId: z.string() }),
      async run(_ctx, input) {
        return { ok: input.orderId };
      },
    });

    // 1. End-to-end ChronographClient with static API key (no CSRF headers or cookies)
    const apiKeyClient = new ChronographClient({ baseUrl, apiKey: opApiKey });
    const startedByKey = await apiKeyClient.start(
      testWf,
      { orderId: "ord-api-1" },
      { workflowId: "wf-api-key-1", idempotencyKey: "idem-api-key-1" },
    );
    expect(startedByKey.outcome).toBe("CREATED");
    const fetchedByKey = await apiKeyClient.getRun(startedByKey.runId);
    expect(fetchedByKey.id).toBe(startedByKey.runId);
    const sigByKey = await apiKeyClient.signal("wf-api-key-1", "ping", { n: 1 }, { idempotencyKey: "sig-k1" });
    expect(sigByKey.duplicated).toBe(false);
    await apiKeyClient.cancel(startedByKey.runId, "Done testing apiKey");

    // 2. End-to-end ChronographClient with OAuth2 client_credentials
    const oauthClient = new ChronographClient({
      baseUrl,
      oauth2: { clientId: "oac_op_a", clientSecret: "oac-op-secret" },
    });
    try {
      const startedByOAuth = await oauthClient.start(
        testWf,
        { orderId: "ord-oauth-1" },
        { workflowId: "wf-oauth-1", idempotencyKey: "idem-oauth-1" },
      );
      expect(startedByOAuth.outcome).toBe("CREATED");
      const fetchedByOAuth = await oauthClient.getRun(startedByOAuth.runId);
      expect(fetchedByOAuth.id).toBe(startedByOAuth.runId);
    } finally {
      oauthClient.close();
    }

    // 3. GET /v1/auth/me returns nullable userId/email + actorId + authMethod for machine callers
    const meKey = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `bearer ${opApiKey}` }, // case-insensitive scheme
    });
    expect(meKey.statusCode).toBe(200);
    expect(meKey.json()).toMatchObject({
      authenticated: true,
      userId: null,
      email: null,
      tenantId: tenantA,
      actorId: "api-key:chg_live_opkey0000001",
      authMethod: "api_key",
      roles: ["operator"],
    });

    // 4. RBAC check after memoized base auth in keyGenerator: viewer API key & viewer OAuth2 token
    //    can GET /v1/runs (200) but MUST get 403 on POST /v1/runs (no RBAC bypass!)
    const viewerRead = await app.inject({
      method: "GET",
      url: "/v1/runs",
      headers: { authorization: `Bearer ${viewerApiKey}` },
    });
    expect(viewerRead.statusCode).toBe(200);

    const viewerWrite = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: { authorization: `Bearer ${viewerApiKey}` },
      payload: { workflowName: "x", input: {} },
    });
    expect(viewerWrite.statusCode).toBe(403);

    const oauthViewerTokRes = await app.inject({
      method: "POST",
      url: "/v1/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "grant_type=client_credentials&client_id=oac_viewer_a&client_secret=oac-viewer-secret",
    });
    expect(oauthViewerTokRes.statusCode).toBe(200);
    const oauthViewerJwt = oauthViewerTokRes.json<{ access_token: string }>().access_token;

    const oauthViewerWrite = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: { authorization: `Bearer ${oauthViewerJwt}` },
      payload: { workflowName: "x", input: {} },
    });
    expect(oauthViewerWrite.statusCode).toBe(403);

    // 5. Revoked/expired API keys & revoked OAuth2 client fail with 401
    for (const badKey of [revokedApiKey, expiredApiKey, "chg_live_unknown0000_0123456789abcdef"]) {
      const r = await app.inject({
        method: "GET",
        url: "/v1/runs",
        headers: { authorization: `Bearer ${badKey}` },
      });
      expect(r.statusCode).toBe(401);
    }
    const revokedOauthRes = await app.inject({
      method: "POST",
      url: "/v1/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "grant_type=client_credentials&client_id=oac_revoked_a&client_secret=oac-revoked-secret",
    });
    expect(revokedOauthRes.statusCode).toBe(401);

    // 6. Malformed Authorization: Bearer header alongside a valid session cookie MUST fail closed (401)
    const malformedWithCookie = await app.inject({
      method: "GET",
      url: "/v1/runs",
      headers: {
        authorization: "Bearer ",
        cookie: cookieApproverA,
      },
    });
    expect(malformedWithCookie.statusCode).toBe(401);

    const extraTokenWithCookie = await app.inject({
      method: "GET",
      url: "/v1/runs",
      headers: {
        authorization: `Bearer ${opApiKey} extra`,
        cookie: cookieApproverA,
      },
    });
    expect(extraTokenWithCookie.statusCode).toBe(401);

    // 7. Cross-audience JWT isolation: worker JWT rejected on /v1/runs; OAuth2 JWT rejected on /v1/worker/*
    const workerJwt = (
      await jwtIssuer.signWorkerToken({
        sub: "worker-client:worker-live-qa",
        tenantId: tenantA,
        namespace: "default",
        queues: ["queue-a"],
        queueMode: "live",
        workerBuildId: "v1",
      })
    ).accessToken;
    const workerOnApi = await app.inject({
      method: "GET",
      url: "/v1/runs",
      headers: { authorization: `Bearer ${workerJwt}` },
    });
    expect(workerOnApi.statusCode).toBe(401);

    const oauthOpTokRes = await app.inject({
      method: "POST",
      url: "/v1/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "grant_type=client_credentials&client_id=oac_op_a&client_secret=oac-op-secret",
    });
    const oauthOpJwt = oauthOpTokRes.json<{ access_token: string }>().access_token;
    const oauthOnWorker = await app.inject({
      method: "POST",
      url: "/v1/worker/tasks/claim",
      headers: { authorization: `Bearer ${oauthOpJwt}` },
      payload: {
        workerId: "rogue",
        queueName: "queue-a",
        queueMode: "live",
        taskType: "WORKFLOW_TURN",
        maxTasks: 1,
        leaseDurationMs: 5000,
        pollWaitMs: 100,
      },
    });
    expect(oauthOnWorker.statusCode).toBe(401);

    // 8. Machine callers can READ /v1/approvals but MUST receive 403 on WebAuthn + ALL approval mutations
    //    (including requirePasskey: false, preventing decided_by FK 500s)
    const noPkRunRes = await adminPool.query<{ run_id: string }>(
      "SELECT run_id FROM chronograph.start_run_v1($1, 'default', 'no-pk-wf', 'wf-machine-appr', 'queue-a', 'idem-machine-appr', $2::jsonb, NULL)",
      [tenantA, JSON.stringify(defaultPayloadCodec.encode({ amt: 100 }))],
    );
    const noPkRunId = noPkRunRes.rows[0]!.run_id;
    const noPkApprovalId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO chronograph.approval_requests (
           tenant_id, run_id, scheduled_seq, command_id, is_shadow,
           required_role, require_passkey, payload_json, payload_digest, status
         ) VALUES ($1, $2, 2, 'root/appr:0:low', false, 'operator', false, '{}'::jsonb, '\\x00'::bytea, 'PENDING')
         RETURNING id`,
        [tenantA, noPkRunId],
      )
    ).rows[0]!.id;

    for (const authHeader of [`Bearer ${opApiKey}`, `Bearer ${oauthOpJwt}`]) {
      const listRes = await app.inject({
        method: "GET",
        url: "/v1/approvals",
        headers: { authorization: authHeader },
      });
      expect(listRes.statusCode).toBe(200);

      const regRes = await app.inject({
        method: "POST",
        url: "/v1/auth/webauthn/register/options",
        headers: { authorization: authHeader },
        payload: {},
      });
      expect(regRes.statusCode).toBe(403);

      const chalRes = await app.inject({
        method: "POST",
        url: `/v1/approvals/${noPkApprovalId}/challenge`,
        headers: { authorization: authHeader },
        payload: { decision: "APPROVED" },
      });
      expect(chalRes.statusCode).toBe(403);

      const decideRes = await app.inject({
        method: "POST",
        url: `/v1/approvals/${noPkApprovalId}/decide`,
        headers: { authorization: authHeader },
        payload: { decision: "APPROVED", reason: "Machine attempt on non-passkey approval" },
      });
      expect(decideRes.statusCode).toBe(403);
    }

    // 9. Public /v1/ui-config requests do not increment MISSING_SESSION metrics
    const metricsBefore = (await app.inject({ method: "GET", url: "/metrics" })).body;
    const missingBefore =
      Number(
        /chronograph_auth_failures_total\{[^}]*error_class="MISSING_SESSION"[^}]*\}\s+(\d+)/.exec(
          metricsBefore,
        )?.[1] ?? "0",
      );
    const uiRes = await app.inject({ method: "GET", url: "/v1/ui-config" });
    expect(uiRes.statusCode).toBe(200);
    const metricsAfter = (await app.inject({ method: "GET", url: "/metrics" })).body;
    const missingAfter =
      Number(
        /chronograph_auth_failures_total\{[^}]*error_class="MISSING_SESSION"[^}]*\}\s+(\d+)/.exec(
          metricsAfter,
        )?.[1] ?? "0",
      );
    expect(missingAfter).toBe(missingBefore);
  });
});
