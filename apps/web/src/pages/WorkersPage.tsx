import { KillWorkerPanel } from "../components/KillWorkerPanel";

export function WorkersPage() {
  return (
    <div className="stack">
      <div className="card">
        <div className="card-header" style={{ marginBottom: 6 }}>
          <div>
            <h2 className="card-title">Workers &amp; Failover Controls</h2>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              Inspect active ECS worker tasks, lease ownership, and run controlled worker-termination
              failover tests.
            </div>
          </div>
        </div>
        <div className="banner banner-warn" style={{ marginBottom: 0 }}>
          <strong>Destructive action:</strong> Stopping a worker sends ECS <code>StopTask</code>{" "}
          immediately. Active leases are reaped and re-claimed by surviving or replacement workers
          automatically.
        </div>
      </div>

      <KillWorkerPanel />
    </div>
  );
}
