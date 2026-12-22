import { useState } from "react";
import type { WorkflowEvent } from "@chronograph/protocol";
import { api } from "../api/client";

function extractInitialOverrideJson(event: WorkflowEvent): string {
  if (event.eventType === "ACTIVITY_COMPLETED") {
    const out = event.payload.output as { v?: number; encoding?: string; data?: unknown };
    const decoded =
      out && typeof out === "object" && out.v === 1 && out.encoding === "superjson"
        ? out.data
        : out;
    return JSON.stringify(decoded, null, 2);
  }
  return "";
}

export function ForkModal({
  parentRunId,
  event,
  onClose,
  onForkCreated,
}: {
  parentRunId: string;
  event: WorkflowEvent;
  onClose: () => void;
  onForkCreated: (newRunId: string) => void;
}) {
  const canOverrideStep = event.eventType === "ACTIVITY_COMPLETED";
  const [enableOverride, setEnableOverride] = useState(canOverrideStep);
  const [overrideJson, setOverrideJson] = useState(() => extractInitialOverrideJson(event));
  const [mockDisburse, setMockDisburse] = useState(true);
  const [mockDisburseJson, setMockDisburseJson] = useState(
    JSON.stringify(
      {
        transferId: "shadow-mock-tx-001",
        idempotencyKey: "shadow-mock-key",
        settledAmountCents: 150000,
      },
      null,
      2,
    ),
  );
  const [reason, setReason] = useState("Time-travel replay verification");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      let stepOverride: unknown = undefined;
      if (canOverrideStep && enableOverride) {
        stepOverride = JSON.parse(overrideJson) as unknown;
      }

      const activityMocks: Record<string, { output?: unknown }> = {};
      if (mockDisburse) {
        activityMocks["disburse-funds"] = {
          output: JSON.parse(mockDisburseJson) as unknown,
        };
      }

      const created = await api.forkRun(parentRunId, {
        forkedFromSeq: event.seq,
        ...(stepOverride !== undefined ? { stepOverride } : {}),
        activityMocks,
        reason,
      });
      onForkCreated(created.runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Fork Shadow Run">
      <div className="modal-panel stack">
        <div className="card-header" style={{ marginBottom: 0 }}>
          <div>
            <h3 className="card-title">Fork Shadow Run from Step #{event.seq}</h3>
            <div className="muted mono" style={{ fontSize: 12 }}>
              {event.eventType} {event.commandId ? `· ${event.commandId}` : ""}
            </div>
          </div>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="banner banner-warn">
          <strong>Fail-Closed Shadow Isolation:</strong> Read-only activities (
          <code>fetch-invoice</code>, <code>verify-sanctions</code>) may execute in shadow mode.
          External side-effect activities (<code>disburse-funds</code>) fail closed with{" "}
          <code>UnmockedShadowActivityError</code> unless explicitly mocked below. Original run
          history remains immutable.
        </div>

        <form className="stack" onSubmit={(e) => void handleSubmit(e)}>
          {canOverrideStep && (
            <div className="stack" style={{ gap: 6 }}>
              <label className="row" style={{ cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={enableOverride}
                  onChange={(e) => setEnableOverride(e.target.checked)}
                />
                <strong>Override output JSON at seq #{event.seq}</strong>
              </label>
              {enableOverride && (
                <textarea
                  aria-label="Step override JSON"
                  className="textarea"
                  value={overrideJson}
                  onChange={(e) => setOverrideJson(e.target.value)}
                />
              )}
            </div>
          )}

          <div className="stack" style={{ gap: 6 }}>
            <label className="row" style={{ cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={mockDisburse}
                onChange={(e) => setMockDisburse(e.target.checked)}
              />
              <strong>Mock external side-effect activity: </strong>
              <code className="mono">disburse-funds</code>
            </label>
            {mockDisburse && (
              <textarea
                aria-label="Mock disburse-funds JSON"
                className="textarea"
                value={mockDisburseJson}
                onChange={(e) => setMockDisburseJson(e.target.value)}
              />
            )}
          </div>

          <div className="stack" style={{ gap: 4 }}>
            <label htmlFor="fork-reason" className="muted" style={{ fontSize: 12 }}>
              Audit Reason
            </label>
            <input
              id="fork-reason"
              className="input"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>

          {error && <div className="banner banner-danger">{error}</div>}

          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "Forking Shadow Run…" : "Launch Shadow Fork"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
