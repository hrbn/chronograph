import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";

function unwrapPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const obj = { ...(payload as Record<string, unknown>) };
  for (const key of ["input", "output", "payload", "nextInput"]) {
    const val = obj[key] as { v?: number; encoding?: string; data?: unknown } | undefined;
    if (val && typeof val === "object" && val.v === 1 && val.encoding === "superjson") {
      obj[key] = val.data;
    }
  }
  return obj;
}

export function DiffViewer({
  leftRunId,
  rightRunId,
}: {
  leftRunId: string;
  rightRunId: string;
}) {
  const { data, isLoading, error } = useQuery({
    queryKey: ["diff", leftRunId, rightRunId],
    queryFn: () => api.diffRuns(leftRunId, rightRunId),
  });

  if (isLoading) return <div className="card muted">Computing (command_id, event_type) diff…</div>;
  if (error) return <div className="banner banner-danger">{String(error)}</div>;
  if (!data) return null;

  return (
    <div className="card stack">
      <div className="card-header" style={{ marginBottom: 4 }}>
        <div>
          <h3 className="card-title">Side-by-Side Execution Diff</h3>
          <div className="muted mono" style={{ fontSize: 12 }}>
            Left: {data.leftRun.id.slice(0, 8)} ({data.leftRun.status}) vs Right:{" "}
            {data.rightRun.id.slice(0, 8)} ({data.rightRun.status})
          </div>
        </div>
        <div className="row">
          <span className="badge badge-suspended">DIVERGED</span>
          <span className="badge badge-failed">LEFT ONLY</span>
          <span className="badge badge-live">RIGHT ONLY</span>
        </div>
      </div>

      <div className="stack" style={{ gap: 8 }}>
        {data.entries.map((entry, idx) => (
          <div
            key={`${entry.commandId ?? idx}-${entry.eventType}`}
            className={`card diff-row-${entry.status}`}
            style={{ padding: 12 }}
          >
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
              <div className="row">
                <span className="mono" style={{ fontWeight: 600 }}>
                  {entry.eventType}
                </span>
                <span className="mono muted" style={{ fontSize: 12 }}>
                  {entry.commandId ?? "root"}
                </span>
              </div>
              <span
                className={`badge ${
                  entry.status === "DIVERGED"
                    ? "badge-suspended"
                    : entry.status === "LEFT_ONLY"
                      ? "badge-failed"
                      : entry.status === "RIGHT_ONLY"
                        ? "badge-live"
                        : "badge-neutral"
                }`}
              >
                {entry.status}
              </span>
            </div>

            {entry.status !== "MATCH" && (
              <div className="grid-2">
                <div>
                  <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                    Original (seq #{entry.leftEvent?.seq ?? "—"})
                  </div>
                  <pre className="code-block">
                    {entry.leftEvent
                      ? JSON.stringify(unwrapPayload(entry.leftEvent.payload), null, 2)
                      : "—"}
                  </pre>
                </div>
                <div>
                  <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                    Fork (seq #{entry.rightEvent?.seq ?? "—"})
                  </div>
                  <pre className="code-block">
                    {entry.rightEvent
                      ? JSON.stringify(unwrapPayload(entry.rightEvent.payload), null, 2)
                      : "—"}
                  </pre>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
