# ADR 004: WebAuthn step-up challenges bound to the approval decision

Status: Accepted
Date: 2026-12-22

## Context

Workflows that control sensitive actions, such as wire disbursements, production deploys, and grants of privileged access, need human approvals that can be verified. Most workflow engines treat an approval as a raw signal. Teams then have to build authentication, RBAC, payload integrity checks, and replay protection in application code.

A basic WebAuthn login prompt proves only who signed in. The signature doesn't cover what the user approved or which decision (`APPROVED` or `REJECTED`) they chose. An attacker or proxy could change the decision or the payout payload in transit.

## Decision

1. Every approval challenge is bound to the canonical payload and the chosen decision. When a workflow creates an approval gate, the control plane computes `payload_digest = SHA-256(canonicalize(payload_json))` with the RFC 8785 JSON Canonicalization Scheme (JCS). A call to `POST /v1/approvals/:id/challenge` must include `{ decision: "APPROVED" | "REJECTED" }`. On each call the endpoint checks `tenant_memberships` RBAC (`required_role` or `tenant_admin`), generates a new cryptographic nonce, and derives `challenge = Base64URL(SHA-256(nonce || ":" || approval_id || ":" || run_id || ":" || scheduled_seq || ":" || decision || ":" || hex(payload_digest)))`.
2. Challenges are stored only in `chronograph.webauthn_challenges` in PostgreSQL, with a 120-second TTL. Approval traffic has low QPS, and keeping challenges out of Redis avoids extra failover routing. `POST /v1/approvals/:id/decide` consumes a challenge atomically with `DELETE FROM chronograph.webauthn_challenges WHERE id = $1 AND user_id = $2 AND expires_at > now() RETURNING *`, so concurrent requests can't replay the same challenge.
3. `@simplewebauthn/server` v13+ verifies the signature, the configured RP ID (`WEBAUTHN_RP_ID`, defaulting to `localhost`), the configured origin (`WEBAUTHN_ORIGIN`, defaulting to `http://localhost:8080`), `userVerification: "required"`, and the W3C `signCount` rules. The control plane converts PostgreSQL `BIGINT` strings with `Number(...)` before this check. With that conversion, a synced passkey that keeps `signCount` at 0 passes, and a hardware key whose counter goes backward fails.
4. The control plane then runs one transaction that follows the global lock order from ADR 002. It checks `status = 'PENDING' AND (expires_at IS NULL OR expires_at > now())`, updates `webauthn_credentials` with optimistic concurrency (`WHERE id = $1 AND sign_count = $stored`), and cancels the paired expiry timer. It then records `APPROVAL_RESOLVED` with a `WebAuthnReceipt` that contains everything needed to verify it, namely `nonce`, `approvalId`, `runId`, `scheduledSeq`, `decision`, `payloadDigest`, `credentialId`, `publicKeyBase64Url`, `authenticatorData`, `clientDataJSON`, `signature`, and `signCount`.

## Consequences

A change to either the payout payload or the approval decision invalidates the passkey signature. Each approval leaves a portable receipt in the append-only event log, and anyone can check that receipt cryptographically. Hardware security keys, synced passkeys, and the Chrome DevTools Virtual Authenticator all work.

The Console SPA and the API must share one origin that is a W3C WebAuthn Secure Context (`http://localhost:8080` or HTTPS). Fastify meets this requirement by serving the Vite SPA through `@fastify/static`.
