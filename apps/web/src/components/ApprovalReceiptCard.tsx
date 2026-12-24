import { useState } from "react";
import type { WebAuthnReceipt } from "@hrbn/chronograph-protocol";
import { formatApprovalStatus, middleTruncate } from "../lib/format";
import { CopyButton } from "./CopyButton";

export function ApprovalReceiptCard({
  receipt,
  actorId,
  reason,
}: {
  receipt: WebAuthnReceipt | null;
  actorId?: string | null;
  reason?: string | null;
}) {
  const [showRaw, setShowRaw] = useState(false);

  if (!receipt) {
    return (
      <div className="banner banner-info">
        Resolved by <code className="mono">{actorId ?? "unknown"}</code> (non-Passkey approval).
        {reason ? ` Reason: ${reason}` : ""}
      </div>
    );
  }

  return (
    <div className="card" style={{ borderColor: "rgba(34, 197, 94, 0.45)", background: "#0d1613" }}>
      <div className="card-header">
        <div className="row">
          <span className="badge badge-success">WebAuthn Passkey Verified</span>
          <span
            className={`badge ${receipt.decision === "APPROVED" ? "badge-success" : "badge-failed"}`}
          >
            {formatApprovalStatus(receipt.decision)}
          </span>
        </div>
        <button
          type="button"
          className="btn"
          onClick={() => setShowRaw((v) => !v)}
        >
          {showRaw ? "Hide Crypto Proof" : "Show Crypto Proof"}
        </button>
      </div>

      <div className="grid-2" style={{ fontSize: 12 }}>
        <div>
          <div className="muted">Approver / Credential ID</div>
          <div className="mono" style={{ wordBreak: "break-all" }}>
            {actorId ?? "verified-user"} / {receipt.credentialId.slice(0, 24)}…
          </div>
        </div>
        <div>
          <div className="muted">RP ID & Origin</div>
          <div className="mono">
            {receipt.rpId} ({receipt.origin})
          </div>
        </div>
        <div>
          <div className="muted">Bound Payload SHA-256 Digest (RFC 8785)</div>
          <div className="row mono" style={{ gap: 4 }}>
            <span title={receipt.payloadDigest}>{middleTruncate(receipt.payloadDigest, 14, 10)}</span>
            <CopyButton value={receipt.payloadDigest} label="Copy SHA-256 digest" />
          </div>
        </div>
        <div>
          <div className="muted">Authenticator Flags & Counter</div>
          <div className="mono">
            UV={String(receipt.userVerified)} · BE={String(receipt.backupEligible)} · BS=
            {String(receipt.backupState)} · signCount={receipt.signCount}
          </div>
        </div>
      </div>

      {reason && (
        <div style={{ marginTop: 10, fontSize: 12 }}>
          <span className="muted">Decision note: </span>
          {reason}
        </div>
      )}

      {showRaw && (
        <pre className="code-block" style={{ marginTop: 12 }}>
          {JSON.stringify(receipt, null, 2)}
        </pre>
      )}
    </div>
  );
}
