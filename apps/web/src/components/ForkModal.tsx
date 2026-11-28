import { useMemo, useState } from "react";
import type { WorkflowEvent } from "@chronograph/protocol";
import { api } from "../api/client";
import { decodeEncodedValue, safeJsonStringify } from "../lib/decodePayload";

interface ActivityMockDraft {
  id: string;
  activityName: string;
  enabled: boolean;
  outputJson: string;
}

interface SyntheticSignalDraft {
  id: string;
  signalName: string;
  payloadJson: string;
}

const CLEAN_BOUNDARY_TYPES = new Set([
  "WORKFLOW_STARTED",
  "WORKFLOW_TURN_COMPLETED",
  "ACTIVITY_COMPLETED",
  "TIMER_FIRED",
  "SIGNAL_RECEIVED",
  "APPROVAL_RESOLVED",
]);

function computeCleanForkSeq(events: WorkflowEvent[], selectedSeq: number): number {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const open = new Set<string>();
  for (const ev of sorted) {
    if (ev.commandId) {
      if (
        ev.eventType === "ACTIVITY_SCHEDULED" ||
        ev.eventType === "TIMER_STARTED" ||
        ev.eventType === "APPROVAL_REQUESTED"
      ) {
        open.add(ev.commandId);
      } else if (
        ev.eventType === "ACTIVITY_COMPLETED" ||
        ev.eventType === "ACTIVITY_FAILED" ||
        ev.eventType === "ACTIVITY_CANCEL_REQUESTED" ||
        ev.eventType === "TIMER_FIRED" ||
        ev.eventType === "TIMER_CANCELED" ||
        ev.eventType === "SIGNAL_TIMED_OUT" ||
        ev.eventType === "APPROVAL_RESOLVED" ||
        ev.eventType === "APPROVAL_EXPIRED"
      ) {
        open.delete(ev.commandId);
      }
    }
    if (ev.seq >= selectedSeq && CLEAN_BOUNDARY_TYPES.has(ev.eventType) && open.size === 0) {
      return ev.seq;
    }
  }
  return selectedSeq;
}

function extractInitialOverrideJson(event: WorkflowEvent): string {
  if (event.eventType === "ACTIVITY_COMPLETED") {
    return safeJsonStringify(decodeEncodedValue(event.payload.output));
  }
  return "";
}

export function ForkModal({
  parentRunId,
  event,
  events,
  onClose,
  onForkCreated,
}: {
  parentRunId: string;
  event: WorkflowEvent;
  events: WorkflowEvent[];
  onClose: () => void;
  onForkCreated: (newRunId: string) => void;
}) {
  const canOverrideStep = event.eventType === "ACTIVITY_COMPLETED";
  const cleanForkSeq = useMemo(() => computeCleanForkSeq(events, event.seq), [events, event.seq]);

  const [enableOverride, setEnableOverride] = useState(canOverrideStep);
  const [overrideJson, setOverrideJson] = useState(() => extractInitialOverrideJson(event));
  const [mocks, setMocks] = useState<ActivityMockDraft[]>([
    {
      id: "mock-disburse",
      activityName: "disburse-funds",
      enabled: true,
      outputJson: JSON.stringify(
        {
          transferId: "shadow-mock-tx-001",
          idempotencyKey: "shadow-mock-key",
          settledAmountCents: 150000,
        },
        null,
        2,
      ),
    },
  ]);
  const [signals, setSignals] = useState<SyntheticSignalDraft[]>([]);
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
      for (const m of mocks) {
        if (!m.enabled || !m.activityName.trim()) continue;
        activityMocks[m.activityName.trim()] = {
          output: JSON.parse(m.outputJson) as unknown,
        };
      }

      const syntheticSignals = signals
        .filter((s) => s.signalName.trim().length > 0)
        .map((s) => ({
          signalName: s.signalName.trim(),
          payload: JSON.parse(s.payloadJson) as unknown,
        }));

      const created = await api.forkRun(parentRunId, {
        forkedFromSeq: cleanForkSeq,
        ...(stepOverride !== undefined && cleanForkSeq !== event.seq
          ? { overrideSeq: event.seq }
          : {}),
        ...(stepOverride !== undefined ? { stepOverride } : {}),
        ...(syntheticSignals.length > 0 ? { syntheticSignals } : {}),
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
              {cleanForkSeq !== event.seq
                ? ` · clean boundary at seq #${cleanForkSeq} (zero open parallel commands)`
                : ""}
            </div>
          </div>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="banner banner-warn">
          <strong>Fail-Closed Shadow Isolation:</strong> Read-only activities may execute in shadow
          mode. External side-effect activities fail closed with{" "}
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

          <div className="stack" style={{ gap: 8 }}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <strong>Activity Mocks (Shadow Overrides)</strong>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  setMocks((prev) => [
                    ...prev,
                    {
                      id: `mock-${Date.now()}`,
                      activityName: "",
                      enabled: true,
                      outputJson: "{}",
                    },
                  ])
                }
              >
                + Add Activity Mock
              </button>
            </div>
            {mocks.map((m) => (
              <div key={m.id} className="stack" style={{ gap: 6 }}>
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <label className="row" style={{ cursor: "pointer", flex: 1 }}>
                    <input
                      type="checkbox"
                      checked={m.enabled}
                      onChange={(e) =>
                        setMocks((prev) =>
                          prev.map((x) => (x.id === m.id ? { ...x, enabled: e.target.checked } : x)),
                        )
                      }
                    />
                    <input
                      aria-label={`Mock activity name ${m.id}`}
                      className="input mono"
                      placeholder="activity-name"
                      value={m.activityName}
                      onChange={(e) =>
                        setMocks((prev) =>
                          prev.map((x) =>
                            x.id === m.id ? { ...x, activityName: e.target.value } : x,
                          ),
                        )
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setMocks((prev) => prev.filter((x) => x.id !== m.id))}
                  >
                    Remove
                  </button>
                </div>
                {m.enabled && (
                  <textarea
                    aria-label={`Mock ${m.activityName || m.id} JSON`}
                    className="textarea"
                    value={m.outputJson}
                    onChange={(e) =>
                      setMocks((prev) =>
                        prev.map((x) => (x.id === m.id ? { ...x, outputJson: e.target.value } : x)),
                      )
                    }
                  />
                )}
              </div>
            ))}
          </div>

          <div className="stack" style={{ gap: 8 }}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <strong>Synthetic Signals (Optional)</strong>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  setSignals((prev) => [
                    ...prev,
                    { id: `sig-${Date.now()}`, signalName: "", payloadJson: "{}" },
                  ])
                }
              >
                + Add Synthetic Signal
              </button>
            </div>
            {signals.map((s) => (
              <div key={s.id} className="stack" style={{ gap: 6 }}>
                <div className="row">
                  <input
                    aria-label={`Synthetic signal name ${s.id}`}
                    className="input mono"
                    placeholder="signal-name"
                    value={s.signalName}
                    onChange={(e) =>
                      setSignals((prev) =>
                        prev.map((x) =>
                          x.id === s.id ? { ...x, signalName: e.target.value } : x,
                        ),
                      )
                    }
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setSignals((prev) => prev.filter((x) => x.id !== s.id))}
                  >
                    Remove
                  </button>
                </div>
                <textarea
                  aria-label={`Synthetic signal payload ${s.id}`}
                  className="textarea"
                  value={s.payloadJson}
                  onChange={(e) =>
                    setSignals((prev) =>
                      prev.map((x) => (x.id === s.id ? { ...x, payloadJson: e.target.value } : x)),
                    )
                  }
                />
              </div>
            ))}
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
