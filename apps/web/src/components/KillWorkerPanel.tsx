import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";

export function KillWorkerPanel() {
  const qc = useQueryClient();
  const [killedInfo, setKilledInfo] = useState<{
    taskId: string;
    killedAtMs: number;
    priorTaskIds: string[];
  } | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const { data, isLoading, error } = useQuery({
    queryKey: ["demo-workers"],
    queryFn: () => api.listDemoWorkers(),
    refetchInterval: (query) => {
      if (query.state.data?.enabled === false) return false;
      return killedInfo ? 1_500 : 4_000;
    },
  });

  const killMutation = useMutation({
    mutationFn: (taskId: string) => api.killDemoWorker(taskId),
    onSuccess: (res) => {
      const now = Date.now();
      setNowMs(now);
      setKilledInfo({
        taskId: res.taskId,
        killedAtMs: now,
        priorTaskIds: (data?.workers ?? []).map((w) => w.taskId),
      });
      void qc.invalidateQueries({ queryKey: ["demo-workers"] });
    },
  });

  const activeIds = (data?.workers ?? []).map((w) => w.taskId);
  const stoppedDisappeared = killedInfo ? !activeIds.includes(killedInfo.taskId) : false;
  const replacementTask = killedInfo
    ? (data?.workers ?? []).find(
        (w) => w.taskId !== killedInfo.taskId && !killedInfo.priorTaskIds.includes(w.taskId),
      )
    : undefined;

  useEffect(() => {
    if (!killedInfo || replacementTask) return;
    const timer = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(timer);
  }, [killedInfo, replacementTask]);

  const elapsedSec = killedInfo ? Math.max(0, Math.floor((nowMs - killedInfo.killedAtMs) / 1000)) : 0;

  return (
    <div className="card stack">
      <div className="card-header" style={{ marginBottom: 0 }}>
        <div>
          <h3 className="card-title">Live Chaos: Kill ECS Worker</h3>
          <div className="muted" style={{ fontSize: 12 }}>
            Force-stop an active worker task via Floci ECS <code>StopTask</code> and observe live
            ECS replacement + lease handoff.
          </div>
        </div>
        {data?.enabled ? (
          <span className="badge badge-live">ECS Connected</span>
        ) : (
          <span className="badge badge-neutral">Disabled</span>
        )}
      </div>

      {isLoading && <div className="muted">Querying ECS worker fleet…</div>}
      {error && <div className="banner banner-danger">{String(error)}</div>}

      {killedInfo && (
        <div className="banner banner-info">
          Sent ECS <code>StopTask</code> to <code className="mono">{killedInfo.taskId}</code> (
          <span className="mono">{elapsedSec}s</span> ago).{" "}
          {replacementTask ? (
            <strong>
              Replacement worker <code className="mono">{replacementTask.taskId}</code> is RUNNING.
            </strong>
          ) : stoppedDisappeared ? (
            <strong>
              Task stopped; {activeIds.length} surviving worker(s) handling active leases.
            </strong>
          ) : (
            <span>Awaiting ECS task stop &amp; lease reap…</span>
          )}
        </div>
      )}

      {data?.enabled && data.workers.length === 0 && (
        <div className="muted">No running worker tasks found in service {data.serviceName}.</div>
      )}

      {data?.enabled && data.workers.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          {data.workers.map((w) => (
            <div
              key={w.taskArn}
              className="row"
              style={{
                justifyContent: "space-between",
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--border)",
                background: "var(--bg)",
              }}
            >
              <div>
                <div className="mono" style={{ fontWeight: 600 }}>
                  {w.taskId}
                </div>
                <div className="muted" style={{ fontSize: 11 }}>
                  {w.containerName} · {w.lastStatus} · active leases:{" "}
                  <strong className="mono">{w.activeLeaseCount}</strong>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-danger"
                disabled={killMutation.isPending}
                onClick={() => killMutation.mutate(w.taskId)}
              >
                Kill Worker
              </button>
            </div>
          ))}
        </div>
      )}

      {killMutation.isError && (
        <div className="banner banner-danger">{String(killMutation.error)}</div>
      )}
    </div>
  );
}
