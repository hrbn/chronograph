import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { WorkflowRunStatus } from "@chronograph/protocol";
import { api } from "../api/client";
import { CopyButton } from "../components/CopyButton";
import {
  formatIbanDisplay,
  formatRelativeTime,
  formatRunDisplayId,
  formatRunStatus,
  formatUsdFromCents,
  normalizeIbanForSubmit,
  parseDollarsToCents,
  runStatusBadgeClass,
} from "../lib/format";

const PAGE_SIZE = 15;
const PASSKEY_THRESHOLD_CENTS = 100_000;

export function RunsPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [statusFilter, setStatusFilter] = useState<WorkflowRunStatus | "">("");
  const [modeFilter, setModeFilter] = useState<"live" | "shadow" | "">("");
  const [workflowFilter, setWorkflowFilter] = useState("");
  const [page, setPage] = useState(0);
  const [sseState, setSseState] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Quick-launch form for vendor-payout demo
  const [invoiceId, setInvoiceId] = useState(`inv-${Date.now().toString().slice(-4)}`);
  const [vendorId, setVendorId] = useState("vendor-acme");
  const [amountDollars, setAmountDollars] = useState("1500.00");
  const [iban, setIban] = useState(() => formatIbanDisplay("DE89370400440532013000"));

  const parsedAmountCents = parseDollarsToCents(amountDollars);

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["runs", statusFilter, workflowFilter],
    queryFn: () =>
      api.listRuns({
        status: statusFilter,
        ...(workflowFilter.trim() ? { workflowName: workflowFilter.trim() } : {}),
      }),
    placeholderData: (prev) => prev,
  });

  // Keep relative timestamps fresh
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  // Live SSE updates for Run Explorer (debounced refresh; falls back automatically when Redis is degraded)
  useEffect(() => {
    const es = new EventSource("/v1/runs/stream", { withCredentials: true });
    let invalidateTimer: ReturnType<typeof setTimeout> | null = null;

    const onOpen = () => setSseState("live");
    const onError = () => setSseState("reconnecting");
    const onRunUpdated = () => {
      setSseState("live");
      if (invalidateTimer) return;
      invalidateTimer = setTimeout(() => {
        invalidateTimer = null;
        void qc.invalidateQueries({ queryKey: ["runs"] });
        void qc.invalidateQueries({ queryKey: ["approvals", "PENDING"] });
      }, 250);
    };

    es.addEventListener("open", onOpen);
    es.addEventListener("error", onError);
    es.addEventListener("run_updated", onRunUpdated);
    return () => {
      if (invalidateTimer) clearTimeout(invalidateTimer);
      es.removeEventListener("open", onOpen);
      es.removeEventListener("error", onError);
      es.removeEventListener("run_updated", onRunUpdated);
      es.close();
    };
  }, [qc]);

  const startMutation = useMutation({
    mutationFn: () => {
      if (parsedAmountCents === null) {
        throw new Error("Enter a valid positive USD amount (for example 1500.00).");
      }
      return api.startRun({
        workflowName: "vendor-payout",
        workflowId: `payout-${invoiceId}-${Date.now().toString().slice(-4)}`,
        queueName: "payments",
        input: {
          invoiceId,
          vendorId,
          amountCents: parsedAmountCents,
          iban: normalizeIbanForSubmit(iban),
          requirePasskey: true,
          simulateDelayMs: 200,
        },
      });
    },
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["runs"] });
      void navigate({ to: "/runs/$runId", params: { runId: res.runId } });
    },
  });

  const allRuns = data?.runs ?? [];
  const filteredRuns = allRuns.filter((run) => {
    if (modeFilter === "live") return !run.isShadow;
    if (modeFilter === "shadow") return run.isShadow;
    return true;
  });
  const totalRuns = filteredRuns.length;
  const totalPages = Math.max(1, Math.ceil(totalRuns / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const displayedRuns = filteredRuns.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const rangeStart = totalRuns === 0 ? 0 : safePage * PAGE_SIZE + 1;
  const rangeEnd = Math.min(totalRuns, safePage * PAGE_SIZE + displayedRuns.length);

  return (
    <div className="grid-main-side">
      <div className="stack">
        <div className="card">
          <div className="card-header" style={{ marginBottom: 12 }}>
            <div className="row" style={{ gap: 10 }}>
              <h2 className="card-title">Workflow Run Explorer</h2>
              {data && (
                <span className="badge badge-neutral tabular-nums">
                  {totalRuns} {totalRuns === 1 ? "run" : "runs"}
                </span>
              )}
            </div>

            <div className="row" style={{ gap: 8 }}>
              <span
                className="live-indicator"
                title={
                  sseState === "live"
                    ? "Connected to real-time run stream"
                    : "Reconnecting to real-time run stream"
                }
              >
                <span
                  className={`live-dot ${sseState === "live" ? "" : "live-dot-warn"}`}
                  aria-hidden="true"
                />
                <span>
                  {sseState === "live"
                    ? "Live"
                    : sseState === "connecting"
                      ? "Connecting…"
                      : "Reconnecting…"}
                </span>
              </span>
              <button
                type="button"
                className="icon-btn"
                title="Refresh runs"
                aria-label="Refresh runs"
                disabled={isFetching}
                onClick={() => void refetch()}
              >
                <svg
                  className={isFetching ? "spin" : undefined}
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    d="M13.5 8A5.5 5.5 0 1 1 11.9 4.1M13.5 2.5V5.25H10.75"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          </div>

          <div className="explorer-toolbar">
            <div className="explorer-filters">
              <select
                aria-label="Filter by mode"
                className="select"
                style={{ width: 146 }}
                value={modeFilter}
                onChange={(e) => {
                  setModeFilter(e.target.value as "live" | "shadow" | "");
                  setPage(0);
                }}
              >
                <option value="">All modes</option>
                <option value="live">Live</option>
                <option value="shadow">Shadow Fork</option>
              </select>

              <select
                aria-label="Filter by status"
                className="select"
                style={{ width: 164 }}
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as WorkflowRunStatus | "");
                  setPage(0);
                }}
              >
                <option value="">All statuses</option>
                <option value="RUNNING">Running</option>
                <option value="SUSPENDED">Suspended</option>
                <option value="COMPLETED">Completed</option>
                <option value="FAILED">Failed</option>
                <option value="QUARANTINED_NONDETERMINISM">Quarantined</option>
                <option value="CANCELED">Canceled</option>
              </select>

              <input
                aria-label="Filter by workflow name"
                className="input"
                style={{ width: 180 }}
                placeholder="Workflow name…"
                value={workflowFilter}
                onChange={(e) => {
                  setWorkflowFilter(e.target.value);
                  setPage(0);
                }}
              />
            </div>

            {(modeFilter || statusFilter || workflowFilter) && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setModeFilter("");
                  setStatusFilter("");
                  setWorkflowFilter("");
                  setPage(0);
                }}
              >
                Clear filters
              </button>
            )}
          </div>

          {isLoading && <div className="muted">Loading workflow runs…</div>}
          {error && <div className="banner banner-danger">{String(error)}</div>}

          {data && (
            <>
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Run</th>
                      <th>Mode</th>
                      <th>Status</th>
                      <th>Queue</th>
                      <th className="cell-right">Seq</th>
                      <th className="cell-right">Updated</th>
                      <th className="cell-chevron" aria-label="Details" />
                    </tr>
                  </thead>
                  <tbody>
                    {displayedRuns.length === 0 && (
                      <tr>
                        <td
                          colSpan={7}
                          className="muted"
                          style={{ textAlign: "center", padding: 24 }}
                        >
                          No workflow runs match your filters. Launch a <code>vendor-payout</code>{" "}
                          run on the right.
                        </td>
                      </tr>
                    )}
                    {displayedRuns.map((run) => {
                      const display = formatRunDisplayId(run);
                      return (
                        <tr
                          key={run.id}
                          className="run-row"
                          onClick={(e) => {
                            const target = e.target as HTMLElement;
                            if (target.closest("a, button")) return;
                            void navigate({ to: "/runs/$runId", params: { runId: run.id } });
                          }}
                        >
                          <td>
                            <div className="run-id-line">
                              <Link
                                to="/runs/$runId"
                                params={{ runId: run.id }}
                                className="run-primary-link mono"
                                title={run.workflowId}
                              >
                                {display.primary}
                              </Link>
                              <CopyButton value={run.id} label="Copy run ID" />
                            </div>
                            <div className="run-secondary-meta mono">
                              {run.workflowName}
                              {display.secondaryRunId ? ` · ${display.secondaryRunId}` : ""}
                              {run.isShadow && run.forkedFromSeq !== null
                                ? ` · from #${run.forkedFromSeq}`
                                : ""}
                            </div>
                          </td>
                          <td>
                            {run.isShadow ? (
                              <span className="badge badge-shadow">Shadow Fork</span>
                            ) : (
                              <span className="badge badge-live">Live</span>
                            )}
                          </td>
                          <td>
                            <span className={`badge ${runStatusBadgeClass(run.status)}`}>
                              {formatRunStatus(run.status)}
                            </span>
                          </td>
                          <td className="mono muted nowrap">{run.queueName}</td>
                          <td className="cell-right mono nowrap tabular-nums">#{run.lastSeq}</td>
                          <td
                            className="cell-right mono muted nowrap tabular-nums"
                            style={{ fontSize: 12 }}
                            title={new Date(run.updatedAt).toLocaleString()}
                          >
                            {formatRelativeTime(run.updatedAt, nowMs)}
                          </td>
                          <td className="cell-chevron">
                            <span className="row-chevron" aria-hidden="true">
                              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                                <path
                                  d="M6.25 4L10.25 8L6.25 12"
                                  stroke="currentColor"
                                  strokeWidth="1.6"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="table-footer">
                <span className="tabular-nums">
                  {totalRuns === 0
                    ? "0 runs"
                    : `Showing ${rangeStart}–${rangeEnd} of ${totalRuns} ${totalRuns === 1 ? "run" : "runs"}`}
                </span>
                <div className="pagination-controls">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={safePage === 0}
                    onClick={() => setPage(Math.max(0, safePage - 1))}
                  >
                    Previous
                  </button>
                  <span className="tabular-nums">
                    Page {safePage + 1} of {totalPages}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={safePage + 1 >= totalPages}
                    onClick={() => setPage(Math.min(totalPages - 1, safePage + 1))}
                  >
                    Next
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="stack">
        <div className="card stack">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h3 className="card-title">Start vendor-payout Workflow</h3>
          </div>

          <div className="preset-group">
            <span className="muted" style={{ fontSize: 12 }}>
              Presets
            </span>
            <div className="preset-grid">
              <button
                type="button"
                className="preset-btn"
                onClick={() => {
                  setInvoiceId(`inv-ok-${Date.now().toString().slice(-4)}`);
                  setAmountDollars("1500.00");
                  setIban(formatIbanDisplay("DE89370400440532013000"));
                }}
              >
                <span className="preset-btn-title">Passkey Payout</span>
                <span className="preset-btn-sub">$1,500 · approval gate</span>
              </button>
              <button
                type="button"
                className="preset-btn"
                onClick={() => {
                  setInvoiceId(`inv-bad-${Date.now().toString().slice(-4)}`);
                  setAmountDollars("500.00");
                  setIban("MALFORMED-IBAN");
                }}
              >
                <span className="preset-btn-title">Step-4 Failure</span>
                <span className="preset-btn-sub">$500 · fork demo</span>
              </button>
            </div>
          </div>

          <div className="stack" style={{ gap: 10 }}>
            <label className="stack" style={{ gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Invoice ID
              </span>
              <input
                className="input mono"
                value={invoiceId}
                onChange={(e) => setInvoiceId(e.target.value)}
              />
            </label>

            <label className="stack" style={{ gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Vendor ID
              </span>
              <input
                className="input mono"
                value={vendorId}
                onChange={(e) => setVendorId(e.target.value)}
              />
            </label>

            <label className="stack" style={{ gap: 4 }}>
              <div className="field-label-row">
                <span className="muted" style={{ fontSize: 12 }}>
                  Amount (USD)
                </span>
                {parsedAmountCents !== null ? (
                  <span className="mono tabular-nums" style={{ fontSize: 12, color: "var(--text)" }}>
                    = {formatUsdFromCents(parsedAmountCents)}
                  </span>
                ) : (
                  <span style={{ fontSize: 12, color: "#fca5a5" }}>Invalid amount</span>
                )}
              </div>
              <div className="input-prefix-wrap">
                <span className="input-prefix" aria-hidden="true">
                  $
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="input input-with-prefix mono"
                  placeholder="1500.00"
                  value={amountDollars}
                  onChange={(e) => setAmountDollars(e.target.value)}
                />
              </div>
              <span className="field-hint">
                {parsedAmountCents !== null && parsedAmountCents >= PASSKEY_THRESHOLD_CENTS
                  ? "Triggers Passkey Approval Gate (≥ $1,000.00)"
                  : "Amounts ≥ $1,000.00 trigger Passkey Approval Gate"}
              </span>
            </label>

            <label className="stack" style={{ gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                IBAN
              </span>
              <input
                className="input mono"
                value={iban}
                onChange={(e) => setIban(formatIbanDisplay(e.target.value))}
              />
            </label>
          </div>

          {startMutation.isError && (
            <div className="banner banner-danger" style={{ marginBottom: 0 }}>
              {String(startMutation.error)}
            </div>
          )}

          <button
            type="button"
            className="btn btn-primary"
            disabled={startMutation.isPending || parsedAmountCents === null}
            onClick={() => startMutation.mutate()}
          >
            {startMutation.isPending ? "Starting…" : "Run Workflow"}
          </button>
        </div>
      </div>
    </div>
  );
}
