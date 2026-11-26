import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";

export function KillWorkerPanel() {
  const qc = useQueryClient();
  const [killedInfo, setKilledInfo] = useState<{
    taskId: string;
    killedAtMs: number;
  } | null>(null);
  const [countdownSec, setCountdownSec] = useState<number>(0);

  const { data, isLoading, error } = useQuery({
    queryKey: ["demo-workers"],
    queryFn: () => api.listDemoWorkers(),
    refetchInterval: 2_000,
  });

  const killMutation = useMutation({
    mutationFn: (taskId: string) => api.killDemoWorker(taskId),
    onSuccess: (res) => {
      setKilledInfo({ taskId: res.taskId, killedAtMs: Date.now() });
      setCountdownSec(5);
      void qc.invalidateQueries({ queryKey: ["demo-workers"] });
    },
  });

  useEffect(() => {
    if (!killedInfo) return;
    const timer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - killedInfo.killedAtMs) / 1000);
      setCountdownSec(Math.max(0, 5 - elapsed));
    }, 250);
    return () => clearInterval(timer);
  }, [killedInfo]);

  return (
    <div className="card stack">
      <div className="card-header" style={{ marginBottom: 0 }}>
        <div>
          <h3 className="card-title">Live Chaos: Kill ECS Worker</h3>
          <div className="muted" style={{ fontSize: 12 }}>
            Force-stop an active worker task via Floci ECS <code>StopTask</code> and watch lease
            failover + auto-replacement.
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
          Sent ECS <code>StopTask</code> to <code className="mono">{killedInfo.taskId}</code>.{" "}
          {countdownSec > 0 ? (
            <>
              Lease TTL expiry countdown: <strong className="mono">{countdownSec}s</strong>
            </>
          ) : (
            <strong>Lease reaped — replacement worker taking over active tasks.</strong>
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
                  {w.containerName ?? data.serviceName} · {w.lastStatus}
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
