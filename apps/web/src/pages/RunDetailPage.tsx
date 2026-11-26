import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import type { WorkflowEvent } from "@chronograph/protocol";
import { api } from "../api/client";
import { DiffViewer } from "../components/DiffViewer";
import { ForkModal } from "../components/ForkModal";
import { TimeTravelScrubber } from "../components/TimeTravelScrubber";

export function RunDetailPage() {
  const { runId } = useParams({ from: "/runs/$runId" });
  const qc = useQueryClient();
  const navigate = useNavigate();

  const [liveEvents, setLiveEvents] = useState<WorkflowEvent[]>([]);
  const [forkTargetEvent, setForkTargetEvent] = useState<WorkflowEvent | null>(null);
  const [showDiff, setShowDiff] = useState(false);

  const uiConfig = useQuery({
    queryKey: ["ui-config"],
    queryFn: () => api.getUiConfig(),
  });

  const runQuery = useQuery({
    queryKey: ["run", runId],
    queryFn: () => api.getRun(runId),
    refetchInterval: 2_000,
  });

  const eventsQuery = useQuery({
    queryKey: ["run-events", runId],
    queryFn: () => api.getRunEvents(runId),
  });

  useEffect(() => {
    if (eventsQuery.data?.events) {
      setLiveEvents(eventsQuery.data.events);
    }
  }, [eventsQuery.data]);

  // Subscribe to lossless SSE stream for real-time updates
  useEffect(() => {
    const es = new EventSource(`/v1/runs/${encodeURIComponent(runId)}/stream`, {
      withCredentials: true,
    });
    const onAnyEvent = (evt: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(evt.data) as WorkflowEvent;
        setLiveEvents((prev) => {
          if (prev.some((e) => e.seq === parsed.seq)) return prev;
          return [...prev, parsed].sort((a, b) => a.seq - b.seq);
        });
        void qc.invalidateQueries({ queryKey: ["run", runId] });
      } catch {
        // ignore malformed frames
      }
    };

    const eventTypes = [
      "WORKFLOW_STARTED",
      "WORKFLOW_TURN_STARTED",
      "WORKFLOW_TURN_COMPLETED",
      "ACTIVITY_SCHEDULED",
      "ACTIVITY_COMPLETED",
      "ACTIVITY_FAILED",
      "TIMER_STARTED",
      "TIMER_FIRED",
      "SIGNAL_RECEIVED",
      "SIGNAL_TIMED_OUT",
      "APPROVAL_REQUESTED",
      "APPROVAL_RESOLVED",
      "APPROVAL_EXPIRED",
      "CLOCK_RECORDED",
      "UUID_RECORDED",
      "PATCH_MARKER",
      "RACE_RESOLVED",
      "WORKFLOW_UNQUARANTINED",
      "WORKFLOW_COMPLETED",
      "WORKFLOW_FAILED",
      "WORKFLOW_CANCELED",
      "WORKFLOW_CONTINUED_AS_NEW",
    ];
    for (const type of eventTypes) {
      es.addEventListener(type, onAnyEvent as EventListener);
    }
    return () => {
      es.close();
    };
  }, [runId, qc]);

  const cancelMutation = useMutation({
    mutationFn: () => api.cancelRun(runId, "Canceled from Chronograph Console"),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["run", runId] }),
  });

  const unquarantineMutation = useMutation({
    mutationFn: () => api.unquarantineRun(runId, "Operator verified build fix"),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["run", runId] }),
  });

  const run = runQuery.data;

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <Link to="/" className="muted">
          &larr; Back to Run Explorer
        </Link>
        {run?.parentRunId && (
          <div className="row">
            <Link to="/runs/$runId" params={{ runId: run.parentRunId }} className="btn">
              View Parent Run ({run.parentRunId.slice(0, 8)})
            </Link>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowDiff((v) => !v)}
            >
              {showDiff ? "Hide Parent Diff" : "Compare vs Parent"}
            </button>
          </div>
        )}
      </div>

      {runQuery.isLoading && <div className="card muted">Loading workflow run…</div>}
      {runQuery.error && <div className="banner banner-danger">{String(runQuery.error)}</div>}

      {run && (
        <div className="card">
          <div className="card-header" style={{ marginBottom: 8 }}>
            <div className="row">
              <h2 className="card-title mono">{run.workflowName}</h2>
              {run.isShadow ? (
                <span className="badge badge-shadow">
                  SHADOW FORK (from seq #{run.forkedFromSeq})
                </span>
              ) : (
                <span className="badge badge-live">LIVE</span>
              )}
              <span
                className={`badge ${
                  run.status === "COMPLETED"
                    ? "badge-completed"
                    : run.status === "FAILED" || run.status === "QUARANTINED_NONDETERMINISM"
                      ? "badge-failed"
                      : run.status === "SUSPENDED"
                        ? "badge-suspended"
                        : "badge-live"
                }`}
              >
                {run.status}
              </span>
            </div>

            <div className="row">
              {(run.status === "RUNNING" || run.status === "SUSPENDED") && (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={cancelMutation.isPending}
                  onClick={() => cancelMutation.mutate()}
                >
                  Cancel Run
                </button>
              )}
              {run.status === "QUARANTINED_NONDETERMINISM" && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={unquarantineMutation.isPending}
                  onClick={() => unquarantineMutation.mutate()}
                >
                  Unquarantine & Resume
                </button>
              )}
            </div>
          </div>

          <div className="row muted mono" style={{ fontSize: 12 }}>
            <span>runId={run.id}</span>
            <span>·</span>
            <span>workflowId={run.workflowId}</span>
            <span>·</span>
            <span>queue={run.queueName}</span>
            <span>·</span>
            <span>lastSeq=#{run.lastSeq}</span>
          </div>

          {run.quarantineDiff && (
            <div className="banner banner-danger" style={{ marginTop: 12, marginBottom: 0 }}>
              <strong>Non-Determinism Quarantined at seq #{run.quarantineDiff.seq}:</strong>{" "}
              expected <code>{run.quarantineDiff.expected}</code> (build{" "}
              <code>{run.quarantineDiff.originalBuildId ?? "unknown"}</code>), got{" "}
              <code>{run.quarantineDiff.actual}</code> (build{" "}
              <code>{run.quarantineDiff.replayBuildId}</code>).
            </div>
          )}
        </div>
      )}

      {showDiff && run?.parentRunId && (
        <DiffViewer leftRunId={run.parentRunId} rightRunId={run.id} />
      )}

      <TimeTravelScrubber
        events={liveEvents}
        jaegerUiUrl={uiConfig.data?.jaegerUiUrl ?? "http://localhost:16686"}
        onForkFromEvent={(ev) => setForkTargetEvent(ev)}
      />

      {forkTargetEvent && (
        <ForkModal
          parentRunId={runId}
          event={forkTargetEvent}
          onClose={() => setForkTargetEvent(null)}
          onForkCreated={(newRunId) => {
            setForkTargetEvent(null);
            void navigate({ to: "/runs/$runId", params: { runId: newRunId } });
          }}
        />
      )}
    </div>
  );
}
