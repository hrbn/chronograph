import { randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { WebAuthnCredentialRecord } from "@chronograph/db";
import {
  buildApprovalChallenge,
  canonicalJsonDigest,
  type ApprovalDecision,
  type WebAuthnReceipt,
} from "@chronograph/protocol";

export interface WebAuthnServiceConfig {
  rpName: string;
  rpId: string;
  origin: string;
}

export class WebAuthnService {
  private readonly rpName: string;
  private readonly rpId: string;
  private readonly origin: string;

  constructor(cfg: WebAuthnServiceConfig) {
    this.rpName = cfg.rpName;
    this.rpId = cfg.rpId;
    this.origin = cfg.origin;
  }

  async createRegistrationOptions(opts: {
    userId: string;
    userEmail: string;
    existingCredentials: WebAuthnCredentialRecord[];
  }): Promise<PublicKeyCredentialCreationOptionsJSON> {
    return generateRegistrationOptions({
      rpName: this.rpName,
      rpID: this.rpId,
      userName: opts.userEmail,
      userID: new TextEncoder().encode(opts.userId),
      attestationType: "none",
      excludeCredentials: opts.existingCredentials.map((c) => ({
        id: c.credentialId,
        transports: c.transports as AuthenticatorTransportFuture[],
      })),
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "required",
      },
      timeout: 120_000,
    });
  }

  async verifyRegistration(opts: {
    response: RegistrationResponseJSON;
    expectedChallenge: string;
  }): Promise<{
    verified: boolean;
    credential?: {
      credentialId: string;
      publicKey: Uint8Array;
      signCount: number;
      backupEligible: boolean;
      backupState: boolean;
      transports: string[];
    };
  }> {
    const verification = await verifyRegistrationResponse({
      response: opts.response,
      expectedChallenge: opts.expectedChallenge,
      expectedOrigin: this.origin,
      expectedRPID: this.rpId,
      requireUserVerification: true,
    });

    if (!verification.verified || !verification.registrationInfo) {
      return { verified: false };
    }

    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    return {
      verified: true,
      credential: {
        credentialId: credential.id,
        publicKey: new Uint8Array(credential.publicKey),
        signCount: Number(credential.counter),
        backupEligible: credentialDeviceType === "multiDevice",
        backupState: Boolean(credentialBackedUp),
        transports: credential.transports ?? [],
      },
    };
  }

  async createApprovalChallengeOptions(opts: {
    approvalId: string;
    runId: string;
    scheduledSeq: number;
    decision: ApprovalDecision;
    payload: unknown;
    userCredentials: WebAuthnCredentialRecord[];
  }): Promise<{
    nonce: string;
    payloadDigestHex: string;
    expectedChallenge: string;
    options: PublicKeyCredentialRequestOptionsJSON;
  }> {
    const nonce = randomBytes(24).toString("base64url");
    const payloadDigestHex = canonicalJsonDigest(opts.payload).toString("hex");
    const expectedChallenge = buildApprovalChallenge({
      nonce,
      approvalId: opts.approvalId,
      runId: opts.runId,
      scheduledSeq: opts.scheduledSeq,
      decision: opts.decision,
      payloadDigestHex,
    });

    // Pass raw 32-byte digest so @simplewebauthn/server base64url-encodes it once (matching expectedChallenge)
    const rawChallengeBytes = new Uint8Array(Buffer.from(expectedChallenge, "base64url"));

    const options = await generateAuthenticationOptions({
      rpID: this.rpId,
      challenge: rawChallengeBytes,
      timeout: 120_000,
      userVerification: "required",
      allowCredentials: opts.userCredentials.map((c) => ({
        id: c.credentialId,
        transports: c.transports as AuthenticatorTransportFuture[],
      })),
    });

    return { nonce, payloadDigestHex, expectedChallenge, options };
  }

  async verifyApprovalAssertion(opts: {
    response: AuthenticationResponseJSON;
    expectedChallenge: string;
    storedCredential: WebAuthnCredentialRecord;
    nonce: string;
    approvalId: string;
    runId: string;
    scheduledSeq: number;
    decision: ApprovalDecision;
    payloadDigestHex: string;
    actorId: string;
  }): Promise<
    | { ok: true; newSignCount: number; receipt: WebAuthnReceipt }
    | { ok: false; error: string }
  > {
    // Re-derive the decision- and payload-bound challenge deterministically to prevent tampering
    const derivedChallenge = buildApprovalChallenge({
      nonce: opts.nonce,
      approvalId: opts.approvalId,
      runId: opts.runId,
      scheduledSeq: opts.scheduledSeq,
      decision: opts.decision,
      payloadDigestHex: opts.payloadDigestHex,
    });
    if (derivedChallenge !== opts.expectedChallenge) {
      return { ok: false, error: "Approval challenge binding mismatch (decision or payload tampered)" };
    }

    const storedSignCount = Number(opts.storedCredential.signCount);

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: opts.response,
        expectedChallenge: derivedChallenge,
        expectedOrigin: this.origin,
        expectedRPID: this.rpId,
        requireUserVerification: true,
        credential: {
          id: opts.storedCredential.credentialId,
          publicKey: new Uint8Array(opts.storedCredential.publicKey),
          counter: storedSignCount,
          transports: opts.storedCredential.transports as AuthenticatorTransportFuture[],
        },
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (!verification.verified) {
      return { ok: false, error: "WebAuthn assertion verification failed" };
    }

    const newSignCount = Number(verification.authenticationInfo.newCounter);
    // W3C signCount rule: synced passkeys (0 -> 0) succeed; if either stored > 0 or new > 0, require new > stored
    if ((storedSignCount > 0 || newSignCount > 0) && newSignCount <= storedSignCount) {
      return {
        ok: false,
        error: `WebAuthn signCount rollback detected (stored=${storedSignCount}, received=${newSignCount})`,
      };
    }

    const receipt: WebAuthnReceipt = {
      nonce: opts.nonce,
      approvalId: opts.approvalId,
      runId: opts.runId,
      scheduledSeq: opts.scheduledSeq,
      decision: opts.decision,
      payloadDigest: opts.payloadDigestHex,
      rpId: this.rpId,
      origin: this.origin,
      credentialId: opts.storedCredential.credentialId,
      publicKeyBase64Url: Buffer.from(opts.storedCredential.publicKey).toString("base64url"),
      authenticatorData: opts.response.response.authenticatorData,
      clientDataJSON: opts.response.response.clientDataJSON,
      signature: opts.response.response.signature,
      signCount: newSignCount,
      userVerified: verification.authenticationInfo.userVerified,
      backupEligible: verification.authenticationInfo.credentialDeviceType === "multiDevice",
      backupState: verification.authenticationInfo.credentialBackedUp,
    };

    return { ok: true, newSignCount, receipt };
  }
}
