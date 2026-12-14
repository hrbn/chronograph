import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ApprovalDecision } from "@hrbn/chronograph-protocol";
import { api, type ApprovalItem } from "../api/client";
import { ApprovalReceiptCard } from "../components/ApprovalReceiptCard";
import { CopyButton } from "../components/CopyButton";
import { formatApprovalStatus, middleTruncate } from "../lib/format";

export function ApprovalsPage() {
  const qc = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<string>("PENDING");
  const [reasonById, setReasonById] = useState<Record<string, string>>({});
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const approvalsQuery = useQuery({
    queryKey: ["approvals", statusFilter],
    queryFn: () => api.listApprovals(statusFilter ? { status: statusFilter } : {}),
    refetchInterval: 2_500,
  });

  const enrollMutation = useMutation({
    mutationFn: () => api.enrollPasskey(),
    onSuccess: (res) => {
      setErrorBanner(null);
      setStatusBanner(`Passkey enrolled successfully (credentialId: ${res.credentialId.slice(0, 20)}…)`);
    },
    onError: (err) => {
      setStatusBanner(null);
      setErrorBanner(err instanceof Error ? err.message : String(err));
    },
  });

  const decideMutation = useMutation({
    mutationFn: (vars: { approval: ApprovalItem; decision: ApprovalDecision }) =>
      api.decideApprovalWithPasskey({
        approvalId: vars.approval.id,
        decision: vars.decision,
        reason: reasonById[vars.approval.id] || `Console ${vars.decision.toLowerCase()}`,
        requirePasskey: vars.approval.requirePasskey,
      }),
    onSuccess: (res) => {
      setErrorBanner(null);
      setStatusBanner(
        `Approval recorded: ${formatApprovalStatus(res.decision)}${res.receipt ? " (WebAuthn receipt signed)" : ""}`,
      );
      void qc.invalidateQueries({ queryKey: ["approvals"] });
    },
    onError: (err) => {
      setStatusBanner(null);
      setErrorBanner(err instanceof Error ? err.message : String(err));
    },
  });

  return (
    <div className="stack">
      <div className="card">
        <div className="card-header" style={{ marginBottom: 8 }}>
          <div>
            <h2 className="card-title">Passkey Approval Inbox</h2>
            <div className="muted" style={{ fontSize: 12 }}>
              Human-in-the-loop governance gates backed by decision-bound WebAuthn cryptographic
              receipts (shadow approvals are isolated and hidden).
            </div>
          </div>
          <div className="row">
            <select
              aria-label="Filter approvals by status"
              className="select"
              style={{ width: 150 }}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="PENDING">Pending</option>
              <option value="APPROVED">Approved</option>
              <option value="REJECTED">Rejected</option>
              <option value="EXPIRED">Expired</option>
              <option value="">All</option>
            </select>
            <button
              type="button"
              className="btn btn-primary"
              disabled={enrollMutation.isPending}
              onClick={() => enrollMutation.mutate()}
            >
              {enrollMutation.isPending ? "Enrolling Passkey…" : "Enroll Passkey"}
            </button>
          </div>
        </div>

        <div className="banner banner-info" style={{ marginBottom: 0 }}>
          <strong>No hardware security key?</strong> In Chrome DevTools, open{" "}
          <em>More Tools &rarr; WebAuthn</em>, check{" "}
          <strong>Enable virtual authenticator environment</strong>, add an authenticator with{" "}
          <code>ctap2</code> + <code>internal</code> + <code>Supports resident keys</code> +{" "}
          <code>Supports user verification</code>, then click <strong>Enroll Passkey</strong> above.
        </div>
      </div>

      {statusBanner && <div className="banner banner-info">{statusBanner}</div>}
      {errorBanner && <div className="banner banner-danger">{errorBanner}</div>}

      {approvalsQuery.isLoading && <div className="card muted">Loading approval requests…</div>}

      {approvalsQuery.data?.approvals.length === 0 && (
        <div className="card muted" style={{ textAlign: "center", padding: 28 }}>
          No {statusFilter ? `${formatApprovalStatus(statusFilter).toLowerCase()} ` : ""}approval
          requests in the live inbox.
        </div>
      )}

      {approvalsQuery.data?.approvals.map((appr) => (
        <div key={appr.id} className="card stack">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <div className="row">
              <span className="mono" style={{ fontWeight: 600 }}>
                {appr.commandId}
              </span>
              <span
                className={`badge ${
                  appr.status === "PENDING"
                    ? "badge-pending"
                    : appr.status === "APPROVED"
                      ? "badge-success"
                      : appr.status === "EXPIRED"
                        ? "badge-neutral"
                        : "badge-failed"
                }`}
              >
                {formatApprovalStatus(appr.status)}
              </span>
              <span className="badge badge-neutral">role: {appr.requiredRole}</span>
              {appr.requirePasskey && <span className="badge badge-shadow">Passkey Required</span>}
            </div>
            <Link to="/runs/$runId" params={{ runId: appr.runId }} className="mono" style={{ fontSize: 12 }}>
              Run {appr.runId.slice(0, 8)} (seq #{appr.scheduledSeq})
            </Link>
          </div>

          <pre className="code-block">{JSON.stringify(appr.payload, null, 2)}</pre>

          <div className="row muted mono" style={{ fontSize: 12, gap: 6 }}>
            <span title={appr.payloadDigestHex}>
              RFC 8785 Payload SHA-256: {middleTruncate(appr.payloadDigestHex, 14, 10)}
            </span>
            <CopyButton value={appr.payloadDigestHex} label="Copy payload SHA-256" />
          </div>

          {appr.status === "PENDING" ? (
            <div className="row">
              <input
                aria-label="Approval reason"
                className="input"
                style={{ flex: 1, minWidth: 220 }}
                placeholder="Decision reason (recorded in immutable audit log)…"
                value={reasonById[appr.id] ?? ""}
                onChange={(e) =>
                  setReasonById((prev) => ({ ...prev, [appr.id]: e.target.value }))
                }
              />
              <button
                type="button"
                className="btn btn-success"
                disabled={decideMutation.isPending}
                onClick={() => decideMutation.mutate({ approval: appr, decision: "APPROVED" })}
              >
                {appr.requirePasskey ? "Approve with Passkey" : "Approve"}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={decideMutation.isPending}
                onClick={() => decideMutation.mutate({ approval: appr, decision: "REJECTED" })}
              >
                {appr.requirePasskey ? "Reject with Passkey" : "Reject"}
              </button>
            </div>
          ) : (
            <ApprovalReceiptCard
              receipt={appr.webauthnReceipt}
              actorId={appr.decidedBy}
              reason={appr.decisionReason}
            />
          )}
        </div>
      ))}
    </div>
  );
}
