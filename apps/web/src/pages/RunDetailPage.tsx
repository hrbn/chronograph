import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { WORKFLOW_EVENT_TYPES, type WorkflowEvent } from "@chronograph/protocol";
import { api } from "../api/client";
import { CopyButton } from "../components/CopyButton";
import { DiffViewer } from "../components/DiffViewer";
import { ForkModal } from "../components/ForkModal";
import { TimeTravelScrubber } from "../components/TimeTravelScrubber";
import {
  formatRunStatus,
  middleTruncate,
  runStatusBadgeClass,
} from "../lib/format";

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

  // Reset per-run local state when navigating between runs (e.g. parent <-> fork)
  useEffect(() => {
    setLiveEvents([]);
    setForkTargetEvent(null);
    setShowDiff(false);
  }, [runId]);

  useEffect(() => {
    const incoming = eventsQuery.data?.events;
    if (!incoming) return;
    setLiveEvents((prev) => {
      const bySeq = new Map<number, WorkflowEvent>();
      for (const e of prev) {
        if (e.runId === runId) bySeq.set(e.seq, e);
      }
      for (const e of incoming) {
        if (e.runId === runId) bySeq.set(e.seq, e);
      }
      return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    });
  }, [eventsQuery.data, runId]);

  // Subscribe to lossless SSE stream for real-time updates (debounced run summary refresh)
  useEffect(() => {
    const es = new EventSource(`/v1/runs/${encodeURIComponent(runId)}/stream`, {
      withCredentials: true,
    });
    let invalidateTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRunRefresh = () => {
      if (invalidateTimer) return;
      invalidateTimer = setTimeout(() => {
        invalidateTimer = null;
        void qc.invalidateQueries({ queryKey: ["run", runId] });
      }, 200);
    };
    const onAnyEvent = (evt: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(evt.data) as WorkflowEvent;
        if (parsed.runId !== runId) return;
        setLiveEvents((prev) => {
          const sameRun = prev.filter((e) => e.runId === runId);
          if (sameRun.some((e) => e.seq === parsed.seq)) return sameRun;
          return [...sameRun, parsed].sort((a, b) => a.seq - b.seq);
        });
        scheduleRunRefresh();
      } catch {
        // ignore malformed frames
      }
    };

    for (const type of WORKFLOW_EVENT_TYPES) {
      es.addEventListener(type, onAnyEvent as EventListener);
    }
    return () => {
      if (invalidateTimer) clearTimeout(invalidateTimer);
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
                  Shadow Fork (from seq #{run.forkedFromSeq})
                </span>
              ) : (
                <span className="badge badge-live">Live</span>
              )}
              <span className={`badge ${runStatusBadgeClass(run.status)}`}>
                {formatRunStatus(run.status)}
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

          <div className="row muted mono" style={{ fontSize: 12, gap: 8 }}>
            <span className="row" style={{ gap: 4 }}>
              <span title={run.id}>runId={middleTruncate(run.id)}</span>
              <CopyButton value={run.id} label="Copy run ID" />
            </span>
            <span>·</span>
            <span className="row" style={{ gap: 4 }}>
              <span title={run.workflowId}>
                workflowId={run.workflowId.length > 34 ? middleTruncate(run.workflowId, 14, 6) : run.workflowId}
              </span>
              <CopyButton value={run.workflowId} label="Copy workflow ID" />
            </span>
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
          events={liveEvents}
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
