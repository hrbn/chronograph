import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { WorkflowRunStatus } from "@chronograph/protocol";
import { api } from "../api/client";
import { KillWorkerPanel } from "../components/KillWorkerPanel";

function statusBadgeClass(status: WorkflowRunStatus): string {
  switch (status) {
    case "RUNNING":
      return "badge-live";
    case "SUSPENDED":
      return "badge-suspended";
    case "COMPLETED":
      return "badge-completed";
    case "FAILED":
    case "QUARANTINED_NONDETERMINISM":
      return "badge-failed";
    default:
      return "badge-neutral";
  }
}

export function RunsPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [statusFilter, setStatusFilter] = useState<WorkflowRunStatus | "">("");
  const [workflowFilter, setWorkflowFilter] = useState("");

  // Quick-launch form for vendor-payout demo
  const [invoiceId, setInvoiceId] = useState(`inv-${Date.now().toString().slice(-4)}`);
  const [vendorId, setVendorId] = useState("vendor-acme");
  const [amountCents, setAmountCents] = useState(150_000);
  const [iban, setIban] = useState("DE89370400440532013000");

  const { data, isLoading, error } = useQuery({
    queryKey: ["runs", statusFilter, workflowFilter],
    queryFn: () =>
      api.listRuns({
        status: statusFilter,
        ...(workflowFilter.trim() ? { workflowName: workflowFilter.trim() } : {}),
      }),
  });

  // Live SSE updates for Run Explorer (debounced refresh; falls back automatically when Redis is degraded)
  useEffect(() => {
    const es = new EventSource("/v1/runs/stream", { withCredentials: true });
    let invalidateTimer: ReturnType<typeof setTimeout> | null = null;
    const onRunUpdated = () => {
      if (invalidateTimer) return;
      invalidateTimer = setTimeout(() => {
        invalidateTimer = null;
        void qc.invalidateQueries({ queryKey: ["runs"] });
      }, 250);
    };
    es.addEventListener("run_updated", onRunUpdated);
    return () => {
      if (invalidateTimer) clearTimeout(invalidateTimer);
      es.removeEventListener("run_updated", onRunUpdated);
      es.close();
    };
  }, [qc]);

  const startMutation = useMutation({
    mutationFn: () =>
      api.startRun({
        workflowName: "vendor-payout",
        workflowId: `payout-${invoiceId}-${Date.now().toString().slice(-4)}`,
        queueName: "payments",
        input: {
          invoiceId,
          vendorId,
          amountCents,
          iban,
          requirePasskey: true,
          simulateDelayMs: 200,
        },
      }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["runs"] });
      void navigate({ to: "/runs/$runId", params: { runId: res.runId } });
    },
  });

  return (
    <div className="grid-main-side">
      <div className="stack">
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Workflow Run Explorer</h2>
              <div className="muted" style={{ fontSize: 12 }}>
                Live durable executions and isolated shadow forks
              </div>
            </div>
            <div className="row">
              <select
                aria-label="Filter by status"
                className="select"
                style={{ width: 180 }}
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as WorkflowRunStatus | "")}
              >
                <option value="">All statuses</option>
                <option value="RUNNING">RUNNING</option>
                <option value="SUSPENDED">SUSPENDED</option>
                <option value="COMPLETED">COMPLETED</option>
                <option value="FAILED">FAILED</option>
                <option value="QUARANTINED_NONDETERMINISM">QUARANTINED</option>
                <option value="CANCELED">CANCELED</option>
              </select>
              <input
                aria-label="Filter by workflow name"
                className="input"
                style={{ width: 170 }}
                placeholder="Workflow name…"
                value={workflowFilter}
                onChange={(e) => setWorkflowFilter(e.target.value)}
              />
            </div>
          </div>

          {isLoading && <div className="muted">Loading workflow runs…</div>}
          {error && <div className="banner banner-danger">{String(error)}</div>}

          {data && (
            <table className="table">
              <thead>
                <tr>
                  <th>Run / Workflow</th>
                  <th>Mode</th>
                  <th>Status</th>
                  <th>Queue</th>
                  <th>Seq</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {data.runs.length === 0 && (
                  <tr>
                    <td colSpan={6} className="muted" style={{ textAlign: "center", padding: 24 }}>
                      No workflow runs match your filters. Launch a <code>vendor-payout</code> run
                      on the right.
                    </td>
                  </tr>
                )}
                {data.runs.map((run) => (
                  <tr key={run.id}>
                    <td>
                      <Link to="/runs/$runId" params={{ runId: run.id }}>
                        <strong className="mono">{run.workflowName}</strong>
                      </Link>
                      <div className="mono muted" style={{ fontSize: 11 }}>
                        {run.workflowId} · {run.id.slice(0, 8)}
                      </div>
                    </td>
                    <td>
                      {run.isShadow ? (
                        <span className="badge badge-shadow">SHADOW FORK</span>
                      ) : (
                        <span className="badge badge-live">LIVE</span>
                      )}
                    </td>
                    <td>
                      <span className={`badge ${statusBadgeClass(run.status)}`}>
                        {run.status === "QUARANTINED_NONDETERMINISM" ? "QUARANTINED" : run.status}
                      </span>
                    </td>
                    <td className="mono">{run.queueName}</td>
                    <td className="mono">#{run.lastSeq}</td>
                    <td className="mono muted" style={{ fontSize: 12 }}>
                      {new Date(run.updatedAt).toLocaleTimeString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="stack">
        <div className="card stack">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h3 className="card-title">Start vendor-payout Workflow</h3>
          </div>

          <div className="row">
            <button
              type="button"
              className="btn"
              onClick={() => {
                setInvoiceId(`inv-ok-${Date.now().toString().slice(-4)}`);
                setAmountCents(150_000);
                setIban("DE89370400440532013000");
              }}
            >
              Preset: Passkey Payout ($1.5k)
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setInvoiceId(`inv-bad-${Date.now().toString().slice(-4)}`);
                setAmountCents(50_000);
                setIban("MALFORMED-IBAN");
              }}
            >
              Preset: Step-4 Failure (Fork Demo)
            </button>
          </div>

          <div className="stack" style={{ gap: 8 }}>
            <label className="stack" style={{ gap: 3 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Invoice ID
              </span>
              <input
                className="input mono"
                value={invoiceId}
                onChange={(e) => setInvoiceId(e.target.value)}
              />
            </label>
            <label className="stack" style={{ gap: 3 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Vendor ID
              </span>
              <input
                className="input mono"
                value={vendorId}
                onChange={(e) => setVendorId(e.target.value)}
              />
            </label>
            <label className="stack" style={{ gap: 3 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Amount (cents; &ge; 100,000 triggers Passkey Approval Gate)
              </span>
              <input
                type="number"
                className="input mono"
                value={amountCents}
                onChange={(e) => setAmountCents(Number(e.target.value))}
              />
            </label>
            <label className="stack" style={{ gap: 3 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                IBAN
              </span>
              <input
                className="input mono"
                value={iban}
                onChange={(e) => setIban(e.target.value)}
              />
            </label>
          </div>

          {startMutation.isError && (
            <div className="banner banner-danger">{String(startMutation.error)}</div>
          )}

          <button
            type="button"
            className="btn btn-primary"
            disabled={startMutation.isPending}
            onClick={() => startMutation.mutate()}
          >
            {startMutation.isPending ? "Starting…" : "Start Workflow Run"}
          </button>
        </div>

        <KillWorkerPanel />
      </div>
    </div>
  );
}
