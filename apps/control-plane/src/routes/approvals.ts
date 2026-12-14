import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { z } from "zod";
import {
  consumeWebAuthnChallenge,
  createWebAuthnChallenge,
  getApprovalById,
  insertWebAuthnCredential,
  listApprovals,
  listUserWebAuthnCredentials,
  resolveApprovalDecision,
  withTenantTx,
} from "@hrbn/chronograph-db";
import {
  ApprovalChallengeRequestSchema,
  ApprovalDecideRequestSchema,
  isUuid,
} from "@hrbn/chronograph-protocol";
import {
  getTracer,
  injectTraceContext,
  withLinkedSpan,
  type ChronographMetrics,
} from "@hrbn/chronograph-protocol/telemetry";
import {
  ALL_READ_ROLES,
  enforcePrincipal,
  type AuthenticatedPrincipal,
  type PrincipalResolver,
} from "../plugins/csrf-rbac.js";
import type { WakeupBus } from "../services/wakeup.js";
import type { WebAuthnService } from "../services/webauthn.js";

const RegisterVerifyBodySchema = z.object({
  challengeId: z.string().uuid(),
  response: z.unknown(),
});

const ListApprovalsQuerySchema = z.object({
  status: z.enum(["PENDING", "APPROVED", "REJECTED", "EXPIRED"]).optional(),
  includeShadow: z.stringbool().default(false),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export interface ApprovalRoutesDeps {
  apiPool: pg.Pool;
  wakeupBus: WakeupBus;
  metrics: ChronographMetrics;
  resolvePrincipal: PrincipalResolver;
  webauthn: WebAuthnService;
}

export function registerApprovalRoutes(app: FastifyInstance, deps: ApprovalRoutesDeps): void {
  const requireHumanPrincipal = async (
    req: Parameters<typeof enforcePrincipal>[1],
    reply: Parameters<typeof enforcePrincipal>[2],
  ): Promise<(AuthenticatedPrincipal & { userId: string; email: string }) | null> => {
    const principal = await enforcePrincipal(deps.resolvePrincipal, req, reply);
    if (!principal) return null;
    if (
      principal.authMethod === "api_key" ||
      principal.authMethod === "oauth2" ||
      !principal.userId ||
      !principal.email
    ) {
      deps.metrics.authFailuresTotal.inc({ status: "403", error_class: "HUMAN_SESSION_REQUIRED" });
      await reply.code(403).send({
        error: "Human interactive session is required for WebAuthn and approval decisions",
      });
      return null;
    }
    return principal as AuthenticatedPrincipal & { userId: string; email: string };
  };

  const loadPendingAuthorizedApproval = async (
    client: pg.PoolClient,
    approvalId: string,
    principal: AuthenticatedPrincipal,
  ) => {
    const approval = await getApprovalById(client, approvalId);
    if (!approval) return { kind: "NOT_FOUND" as const };
    if (approval.status !== "PENDING") {
      return { kind: "NOT_PENDING" as const, status: approval.status };
    }
    const permitted =
      principal.roles.includes(approval.requiredRole) || principal.roles.includes("tenant_admin");
    if (!permitted) {
      return { kind: "FORBIDDEN" as const, requiredRole: approval.requiredRole };
    }
    return { kind: "READY" as const, approval };
  };
  // 1. Passkey registration options (human interactive session required)
  app.post("/v1/auth/webauthn/register/options", async (req, reply) => {
    const principal = await requireHumanPrincipal(req, reply);
    if (!principal) return;

    const result = await withTenantTx(deps.apiPool, principal.tenantId, async (c) => {
      const existing = await listUserWebAuthnCredentials(c, principal.userId);
      const options = await deps.webauthn.createRegistrationOptions({
        userId: principal.userId,
        userEmail: principal.email,
        existingCredentials: existing,
      });
      const { id: challengeId } = await createWebAuthnChallenge(c, {
        tenantId: principal.tenantId,
        userId: principal.userId,
        approvalId: null,
        decision: null,
        nonce: "registration",
        expectedChallenge: options.challenge,
        ttlSeconds: 120,
      });
      return { challengeId, options };
    });

    return result;
  });

  // 2. Passkey registration verify (human interactive session required)
  app.post("/v1/auth/webauthn/register/verify", async (req, reply) => {
    const principal = await requireHumanPrincipal(req, reply);
    if (!principal) return;

    const parsed = RegisterVerifyBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid registration verify payload", issues: parsed.error.issues });
    }

    const consumed = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      consumeWebAuthnChallenge(c, {
        challengeId: parsed.data.challengeId,
        userId: principal.userId,
      }),
    );
    if (!consumed || consumed.approvalId !== null) {
      deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "WEBAUTHN_CHALLENGE_INVALID" });
      return reply.code(400).send({ error: "Registration challenge not found, already used, or expired" });
    }

    let verified;
    try {
      verified = await deps.webauthn.verifyRegistration({
        response: parsed.data.response as RegistrationResponseJSON,
        expectedChallenge: consumed.expectedChallenge,
      });
    } catch (err) {
      deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "WEBAUTHN_REG_VERIFY_FAILED" });
      return reply.code(400).send({ error: err instanceof Error ? err.message : "WebAuthn registration failed" });
    }

    if (!verified.verified || !verified.credential) {
      deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "WEBAUTHN_REG_VERIFY_FAILED" });
      return reply.code(400).send({ error: "WebAuthn registration verification failed" });
    }

    const cred = verified.credential;
    const saved = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      insertWebAuthnCredential(c, {
        tenantId: principal.tenantId,
        userId: principal.userId,
        credentialId: cred.credentialId,
        publicKey: cred.publicKey,
        signCount: cred.signCount,
        backupEligible: cred.backupEligible,
        backupState: cred.backupState,
        transports: cred.transports,
      }),
    );

    return reply.code(201).send({
      verified: true,
      id: saved.id,
      credentialId: cred.credentialId,
    });
  });

  // 3. List approvals (excludes shadow approvals by default)
  app.get("/v1/approvals", async (req, reply) => {
    const principal = await enforcePrincipal(deps.resolvePrincipal, req, reply, ALL_READ_ROLES);
    if (!principal) return;

    const parsed = ListApprovalsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid approvals query", issues: parsed.error.issues });
    }

    const approvals = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      listApprovals(c, {
        ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
        includeShadow: parsed.data.includeShadow,
        limit: parsed.data.limit,
      }),
    );
    return { approvals };
  });

  // 4. Get single approval
  app.get<{ Params: { id: string } }>("/v1/approvals/:id", async (req, reply) => {
    const principal = await enforcePrincipal(deps.resolvePrincipal, req, reply, ALL_READ_ROLES);
    if (!principal) return;
    if (!isUuid(req.params.id)) {
      return reply.code(400).send({ error: "Invalid approval ID format" });
    }

    const approval = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      getApprovalById(c, req.params.id),
    );
    if (!approval) {
      return reply.code(404).send({ error: "Approval request not found" });
    }
    return approval;
  });

  // 5. Issue decision-bound WebAuthn step-up challenge (120s PostgreSQL challenge row)
  app.post<{ Params: { id: string } }>("/v1/approvals/:id/challenge", async (req, reply) => {
    const principal = await requireHumanPrincipal(req, reply);
    if (!principal) return;
    if (!isUuid(req.params.id)) {
      return reply.code(400).send({ error: "Invalid approval ID format" });
    }

    const parsed = ApprovalChallengeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid approval challenge body", issues: parsed.error.issues });
    }

    const result = await withTenantTx(deps.apiPool, principal.tenantId, async (c) => {
      const checked = await loadPendingAuthorizedApproval(c, req.params.id, principal);
      if (checked.kind !== "READY") return checked;
      const { approval } = checked;

      const creds = await listUserWebAuthnCredentials(c, principal.userId);
      if (approval.requirePasskey && creds.length === 0) {
        return { kind: "NO_PASSKEY" as const };
      }

      const generated = await deps.webauthn.createApprovalChallengeOptions({
        approvalId: approval.id,
        runId: approval.runId,
        scheduledSeq: approval.scheduledSeq,
        decision: parsed.data.decision,
        payload: approval.payload,
        userCredentials: creds,
      });

      const { id: challengeId } = await createWebAuthnChallenge(c, {
        tenantId: principal.tenantId,
        userId: principal.userId,
        approvalId: approval.id,
        decision: parsed.data.decision,
        nonce: generated.nonce,
        expectedChallenge: generated.expectedChallenge,
        ttlSeconds: 120,
      });

      return {
        kind: "OK" as const,
        challengeId,
        payloadDigestHex: generated.payloadDigestHex,
        options: generated.options,
      };
    });

    if (result.kind === "NOT_FOUND") {
      return reply.code(404).send({ error: "Approval request not found" });
    }
    if (result.kind === "NOT_PENDING") {
      return reply.code(409).send({ error: `Approval is already ${result.status}` });
    }
    if (result.kind === "FORBIDDEN") {
      deps.metrics.authFailuresTotal.inc({ status: "403", error_class: "APPROVAL_ROLE_FORBIDDEN" });
      return reply.code(403).send({ error: `Requires role "${result.requiredRole}" or "tenant_admin"` });
    }
    if (result.kind === "NO_PASSKEY") {
      return reply.code(428).send({ error: "Passkey enrollment required before approving this request" });
    }

    return {
      challengeId: result.challengeId,
      payloadDigestHex: result.payloadDigestHex,
      options: result.options,
    };
  });

  // 6. Decide approval (human interactive session required; enforces required_role + Passkey)
  app.post<{ Params: { id: string } }>("/v1/approvals/:id/decide", async (req, reply) => {
    const principal = await requireHumanPrincipal(req, reply);
    if (!principal) return;
    if (!isUuid(req.params.id)) {
      return reply.code(400).send({ error: "Invalid approval ID format" });
    }

    const parsed = ApprovalDecideRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid approval decide body", issues: parsed.error.issues });
    }
    const body = parsed.data;

    // Pre-fetch approval & user credentials; atomically consume challenge if Passkey is required
    const precheck = await withTenantTx(deps.apiPool, principal.tenantId, async (c) => {
      const checked = await loadPendingAuthorizedApproval(c, req.params.id, principal);
      if (checked.kind !== "READY") return checked;
      const { approval } = checked;

      if (!approval.requirePasskey) {
        return { kind: "NO_PASSKEY_NEEDED" as const, approval };
      }

      if (!body.challengeId || !body.assertion) {
        return { kind: "PASSKEY_REQUIRED" as const };
      }

      const consumed = await consumeWebAuthnChallenge(c, {
        challengeId: body.challengeId,
        userId: principal.userId,
      });
      if (!consumed) {
        return { kind: "CHALLENGE_INVALID" as const };
      }
      if (consumed.approvalId !== approval.id || consumed.decision !== body.decision) {
        return { kind: "CHALLENGE_MISMATCH" as const };
      }

      const creds = await listUserWebAuthnCredentials(c, principal.userId);
      const authResp = body.assertion as AuthenticationResponseJSON;
      const matchedCred = creds.find((cr) => cr.credentialId === authResp.id);
      if (!matchedCred) {
        return { kind: "CREDENTIAL_UNKNOWN" as const };
      }

      return {
        kind: "VERIFY_PASSKEY" as const,
        approval,
        consumed,
        matchedCred,
        authResp,
      };
    });

    if (precheck.kind === "NOT_FOUND") {
      return reply.code(404).send({ error: "Approval request not found" });
    }
    if (precheck.kind === "NOT_PENDING") {
      return reply.code(409).send({ error: `Approval is already ${precheck.status}` });
    }
    if (precheck.kind === "FORBIDDEN") {
      deps.metrics.authFailuresTotal.inc({ status: "403", error_class: "APPROVAL_ROLE_FORBIDDEN" });
      return reply.code(403).send({ error: `Requires role "${precheck.requiredRole}" or "tenant_admin"` });
    }
    if (precheck.kind === "PASSKEY_REQUIRED") {
      deps.metrics.authFailuresTotal.inc({ status: "400", error_class: "WEBAUTHN_REQUIRED" });
      return reply.code(400).send({ error: "Passkey verification (challengeId and webauthnResponse) is required" });
    }
    if (precheck.kind === "CHALLENGE_INVALID") {
      deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBAUTHN_CHALLENGE_REPLAY_OR_EXPIRED" });
      return reply.code(401).send({ error: "WebAuthn challenge is invalid, expired, or already consumed" });
    }
    if (precheck.kind === "CHALLENGE_MISMATCH") {
      deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBAUTHN_DECISION_MISMATCH" });
      return reply.code(401).send({ error: "WebAuthn challenge does not match this approval or decision" });
    }
    if (precheck.kind === "CREDENTIAL_UNKNOWN") {
      deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBAUTHN_CREDENTIAL_UNKNOWN" });
      return reply.code(401).send({ error: "WebAuthn credential does not belong to authenticated user" });
    }

    let receipt = null;
    let credentialUpdate:
      | { credentialRowId: string; expectedSignCount: number; newSignCount: number }
      | undefined;

    if (precheck.kind === "VERIFY_PASSKEY") {
      const verified = await deps.webauthn.verifyApprovalAssertion({
        response: precheck.authResp,
        expectedChallenge: precheck.consumed.expectedChallenge,
        storedCredential: precheck.matchedCred,
        nonce: precheck.consumed.nonce,
        approvalId: precheck.approval.id,
        runId: precheck.approval.runId,
        scheduledSeq: precheck.approval.scheduledSeq,
        decision: body.decision,
        payloadDigestHex: precheck.approval.payloadDigestHex,
      });
      if (!verified.ok) {
        deps.metrics.authFailuresTotal.inc({ status: "401", error_class: "WEBAUTHN_ASSERTION_INVALID" });
        return reply.code(401).send({ error: verified.error });
      }
      receipt = verified.receipt;
      credentialUpdate = {
        credentialRowId: precheck.matchedCred.id,
        expectedSignCount: precheck.matchedCred.signCount,
        newSignCount: verified.newSignCount,
      };
    }

    const resolveRes = await withLinkedSpan(
      getTracer("chronograph-control-plane"),
      "chronograph.approval.decide",
      {
        attributes: {
          "chronograph.approval_id": precheck.approval.id,
          "chronograph.run_id": precheck.approval.runId,
          "chronograph.decision": body.decision,
        },
      },
      async () => {
        const traceCtx = injectTraceContext();
        return withTenantTx(deps.apiPool, principal.tenantId, (c) =>
          resolveApprovalDecision(c, {
            approvalId: precheck.approval.id,
            actorId: principal.userId,
            decision: body.decision,
            reason: body.reason ?? null,
            receipt,
            traceContext: traceCtx,
            ...(credentialUpdate !== undefined ? { credentialUpdate } : {}),
          }),
        );
      },
    );

    if (!resolveRes.ok) {
      return reply.code(409).send({ error: `Approval could not be resolved (${resolveRes.conflict})` });
    }

    deps.wakeupBus.notifyRunCommitted({
      tenantId: principal.tenantId,
      runId: precheck.approval.runId,
      wakeups: resolveRes.wakeups,
    });

    return {
      ok: true,
      approvalId: precheck.approval.id,
      decision: body.decision,
      receipt,
    };
  });
}
