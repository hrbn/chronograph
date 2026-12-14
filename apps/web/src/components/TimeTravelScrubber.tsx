import { useMemo, useState } from "react";
import type { WorkflowEvent } from "@hrbn/chronograph-protocol";
import { decodeEventPayload, safeJsonStringify } from "../lib/decodePayload";
import { ApprovalReceiptCard } from "./ApprovalReceiptCard";

function extractTraceId(traceparent: string | undefined): string | null {
  if (!traceparent) return null;
  const parts = traceparent.split("-");
  return parts.length >= 2 && parts[1] ? parts[1] : null;
}

export function TimeTravelScrubber({
  events,
  jaegerUiUrl,
  onForkFromEvent,
}: {
  events: WorkflowEvent[];
  jaegerUiUrl: string;
  onForkFromEvent: (event: WorkflowEvent) => void;
}) {
  const [selectedIdx, setSelectedIdx] = useState<number>(() => Math.max(0, events.length - 1));
  const clampedIdx = Math.min(selectedIdx, Math.max(0, events.length - 1));
  const selectedEvent = events[clampedIdx] ?? null;

  const durationsMs = useMemo(() => {
    const scheduledAtBySeq = new Map<number, number>();
    for (const ev of events) {
      if (
        ev.eventType === "ACTIVITY_SCHEDULED" ||
        ev.eventType === "TIMER_STARTED" ||
        ev.eventType === "APPROVAL_REQUESTED"
      ) {
        scheduledAtBySeq.set(ev.seq, new Date(ev.createdAt).getTime());
      }
    }
    return events.map((ev, i) => {
      const t = new Date(ev.createdAt).getTime();
      if (ev.scheduledSeq && scheduledAtBySeq.has(ev.scheduledSeq)) {
        return Math.max(0, t - scheduledAtBySeq.get(ev.scheduledSeq)!);
      }
      if (i === 0) return 0;
      const prev = new Date(events[i - 1]!.createdAt).getTime();
      return Math.max(0, t - prev);
    });
  }, [events]);

  const maxDuration = Math.max(1, ...durationsMs);

  const traceId = useMemo(() => {
    for (const ev of events) {
      const id = extractTraceId(ev.traceContext?.traceparent);
      if (id) return id;
    }
    return null;
  }, [events]);

  if (events.length === 0) {
    return <div className="muted">No events recorded yet.</div>;
  }

  const isForkable =
    selectedEvent !== null &&
    (selectedEvent.eventType === "ACTIVITY_COMPLETED" ||
      selectedEvent.eventType === "WORKFLOW_TURN_COMPLETED" ||
      selectedEvent.eventType === "APPROVAL_RESOLVED" ||
      selectedEvent.eventType === "SIGNAL_RECEIVED" ||
      selectedEvent.eventType === "TIMER_FIRED");

  return (
    <div className="stack">
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title">Time-Travel Scrubber</h3>
            <div className="muted" style={{ fontSize: 12 }}>
              Inspecting step <span className="mono">#{selectedEvent?.seq ?? 0}</span> of{" "}
              <span className="mono">{events.length}</span>
            </div>
          </div>
          <div className="row">
            {traceId && (
              <a
                className="btn"
                href={`${jaegerUiUrl.replace(/\/$/, "")}/trace/${traceId}`}
                target="_blank"
                rel="noreferrer"
              >
                Open Jaeger Trace
              </a>
            )}
            <button
              type="button"
              className="btn btn-primary"
              disabled={!isForkable}
              onClick={() => selectedEvent && onForkFromEvent(selectedEvent)}
              title={
                isForkable
                  ? "Fork a shadow execution from this step"
                  : "Select a completed step or turn boundary to fork"
              }
            >
              Fork from Step #{selectedEvent?.seq}
            </button>
          </div>
        </div>

        <div className="scrubber-track">
          <input
            aria-label="Event sequence scrubber"
            type="range"
            className="scrubber-slider"
            min={0}
            max={Math.max(0, events.length - 1)}
            value={clampedIdx}
            onChange={(e) => setSelectedIdx(Number(e.target.value))}
          />

          <div className="timeline-list">
            {events.map((ev, i) => {
              const dur = durationsMs[i] ?? 0;
              const pct = Math.min(100, Math.max(4, Math.round((dur / maxDuration) * 100)));
              return (
                <button
                  key={ev.seq}
                  type="button"
                  className={`timeline-row ${i === clampedIdx ? "selected" : ""}`}
                  style={{ textAlign: "left", color: "inherit" }}
                  onClick={() => setSelectedIdx(i)}
                >
                  <span className="mono muted">#{ev.seq}</span>
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {ev.eventType}
                  </span>
                  <div className="stack" style={{ gap: 4 }}>
                    <span className="mono muted" style={{ fontSize: 12 }}>
                      {ev.commandId ?? "—"}
                      {ev.workerBuildId ? ` · build=${ev.workerBuildId}` : ""}
                    </span>
                    <div className="duration-bar-wrap">
                      <div className="duration-bar-fill" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                  <span className="mono muted" style={{ textAlign: "right" }}>
                    {dur}ms
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {selectedEvent && (
        <div className="card stack">
          <div className="card-header" style={{ marginBottom: 4 }}>
            <div className="row">
              <h4 className="card-title mono">
                seq #{selectedEvent.seq} · {selectedEvent.eventType}
              </h4>
              {selectedEvent.workerBuildId && (
                <span className="badge badge-neutral mono">build: {selectedEvent.workerBuildId}</span>
              )}
            </div>
            <span className="mono muted" style={{ fontSize: 12 }}>
              {new Date(selectedEvent.createdAt).toLocaleString()}
            </span>
          </div>

          {selectedEvent.commandId && (
            <div className="stack" style={{ gap: 4 }}>
              <div className="muted" style={{ fontSize: 12 }}>
                Command &amp; Attempt Lifecycle (<code>{selectedEvent.commandId}</code>)
              </div>
              <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                {events
                  .filter((e) => e.commandId === selectedEvent.commandId)
                  .map((e) => (
                    <span key={e.seq} className="badge badge-neutral mono">
                      #{e.seq} {e.eventType}
                      {e.eventType === "ACTIVITY_SCHEDULED"
                        ? ` (maxAttempts=${e.payload.maxAttempts})`
                        : ""}
                      {e.workerBuildId ? ` [${e.workerBuildId}]` : ""}
                    </span>
                  ))}
              </div>
            </div>
          )}

          {selectedEvent.eventType === "APPROVAL_RESOLVED" && (
            <ApprovalReceiptCard
              receipt={selectedEvent.payload.receipt}
              actorId={selectedEvent.payload.actorId}
              reason={selectedEvent.payload.reason}
            />
          )}

          <pre className="code-block">
            {safeJsonStringify(decodeEventPayload(selectedEvent.payload))}
          </pre>
        </div>
      )}
    </div>
  );
}
