# ADR 004: Decision-Bound WebAuthn Step-Up Challenges in PostgreSQL

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

High-stakes business workflows (wire disbursements, production deploys, privileged access grants) require verifiable human governance. Standard workflow engines treat human approval as an unopinionated raw signal, leaving authentication, RBAC, tamper-proof payload binding, and replay protection to ad-hoc userland code.

A naïve WebAuthn prompt ("authenticate to prove you are logged in") does **not** cryptographically bind *what* the user approved or *which decision* (`APPROVED` vs. `REJECTED`) they signed — an attacker or proxy could swap the decision or mutate the payout payload in transit.

## Decision

1. **RFC 8785 Payload & Decision Challenge Binding**:
   - When an approval gate is requested, the Control Plane computes `payload_digest = SHA-256(canonicalize(payload_json))` using RFC 8785 JSON Canonicalization Scheme (JCS).
   - `POST /v1/approvals/:id/challenge` requires an explicit `{ decision: "APPROVED" | "REJECTED" }`, checks per-request `tenant_memberships` RBAC (`required_role` or `tenant_admin`), generates a fresh cryptographic nonce, and derives:
     `challenge = Base64URL(SHA-256(nonce || ":" || approval_id || ":" || run_id || ":" || scheduled_seq || ":" || decision || ":" || hex(payload_digest)))`.
2. **Single Authoritative PostgreSQL Challenge Store**:
   - Challenges (120-second TTL) are stored exclusively in `chronograph.webauthn_challenges` rather than Redis, avoiding dual-backend failover routing for low-QPS approvals.
   - `POST /v1/approvals/:id/decide` atomically consumes the challenge via `DELETE FROM chronograph.webauthn_challenges WHERE id = $1 AND user_id = $2 AND expires_at > now() RETURNING *`, making challenge replay impossible even under concurrent requests.
3. **W3C Passkey Verification & Self-Verifiable Receipts**:
   - `@simplewebauthn/server` v13+ verifies signature, RP ID (`localhost`), origin (`http://localhost:8080`), `userVerification: "required"`, and W3C `signCount` semantics (converting PostgreSQL `BIGINT` strings with `Number(...)` so synced passkeys with `signCount = 0 -> 0` succeed while hardware counter rollbacks are rejected).
   - Inside a single global-lock-order transaction, the Control Plane checks `status = 'PENDING' AND (expires_at IS NULL OR expires_at > now())`, updates `webauthn_credentials` with optimistic concurrency (`WHERE id = $1 AND sign_count = $stored`), cancels the paired expiry timer, and records `APPROVAL_RESOLVED` containing the full self-verifiable `WebAuthnReceipt` (`nonce`, `approvalId`, `runId`, `scheduledSeq`, `decision`, `payloadDigest`, `credentialId`, `publicKeyBase64Url`, `authenticatorData`, `clientDataJSON`, `signature`, `signCount`).

## Consequences

- **Pros**: Tampering with either the payout payload or the approval decision invalidates the Passkey signature; every approval leaves a portable, cryptographically auditable receipt inside the append-only event log; works with both hardware security keys and synced passkeys (plus Chrome DevTools Virtual Authenticator).
- **Cons**: Requires the Console SPA and API to share a W3C WebAuthn Secure Context origin (`http://localhost:8080` or HTTPS), satisfied by serving the Vite SPA directly from Fastify via `@fastify/static`.
