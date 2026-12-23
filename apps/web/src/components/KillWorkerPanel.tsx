import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { formatTitleWord, middleTruncate } from "../lib/format";
import { CopyButton } from "./CopyButton";

export function KillWorkerPanel() {
  const qc = useQueryClient();
  const [confirmTaskId, setConfirmTaskId] = useState<string | null>(null);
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
      setConfirmTaskId(null);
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
          <h3 className="card-title">ECS Workers</h3>
          {data?.serviceName && (
            <div className="muted" style={{ fontSize: 12 }}>
              Service <code className="mono">{data.serviceName}</code>
            </div>
          )}
        </div>
        {data?.enabled ? (
          <span className="badge badge-success">ECS Connected</span>
        ) : (
          <span className="badge badge-neutral">Disabled</span>
        )}
      </div>

      {isLoading && <div className="muted">Querying ECS worker fleet…</div>}
      {error && <div className="banner banner-danger">{String(error)}</div>}

      {killedInfo && (
        <div className="banner banner-info" style={{ marginBottom: 0 }}>
          Sent ECS <code>StopTask</code> to{" "}
          <code className="mono" title={killedInfo.taskId}>
            {middleTruncate(killedInfo.taskId)}
          </code>{" "}
          (<span className="mono">{elapsedSec}s</span> ago).{" "}
          {replacementTask ? (
            <strong>
              Replacement worker{" "}
              <code className="mono" title={replacementTask.taskId}>
                {middleTruncate(replacementTask.taskId)}
              </code>{" "}
              is running.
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
        <div className="worker-list">
          {data.workers.map((w) => {
            const isConfirming = confirmTaskId === w.taskId;
            return (
              <div key={w.taskArn} className="row worker-row">
                <div>
                  <div className="row" style={{ gap: 6 }}>
                    <span className="mono" style={{ fontWeight: 600 }} title={w.taskId}>
                      {middleTruncate(w.taskId)}
                    </span>
                    <CopyButton value={w.taskId} label="Copy task ID" />
                    <span
                      className={`badge ${
                        w.lastStatus.toUpperCase() === "RUNNING"
                          ? "badge-success"
                          : "badge-neutral"
                      }`}
                    >
                      {formatTitleWord(w.lastStatus)}
                    </span>
                  </div>
                  <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                    {w.containerName} · active leases:{" "}
                    <strong className="mono">{w.activeLeaseCount}</strong>
                  </div>
                </div>

                {isConfirming ? (
                  <div className="row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={killMutation.isPending}
                      onClick={() => setConfirmTaskId(null)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger-solid"
                      disabled={killMutation.isPending}
                      onClick={() => killMutation.mutate(w.taskId)}
                    >
                      {killMutation.isPending ? "Stopping…" : "Confirm Kill"}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={killMutation.isPending}
                    onClick={() => setConfirmTaskId(w.taskId)}
                  >
                    Kill Worker
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {killMutation.isError && (
        <div className="banner banner-danger" style={{ marginBottom: 0 }}>
          {String(killMutation.error)}
        </div>
      )}
    </div>
  );
}
