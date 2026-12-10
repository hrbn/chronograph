import type { WorkflowRunStatus } from "@chronograph/protocol";

export function formatRunStatus(status: WorkflowRunStatus): string {
  switch (status) {
    case "RUNNING":
      return "Running";
    case "SUSPENDED":
      return "Suspended";
    case "COMPLETED":
      return "Completed";
    case "FAILED":
      return "Failed";
    case "CANCELED":
      return "Canceled";
    case "CONTINUED_AS_NEW":
      return "Continued as New";
    case "QUARANTINED_NONDETERMINISM":
      return "Quarantined";
    default:
      return status;
  }
}

export function runStatusBadgeClass(status: WorkflowRunStatus): string {
  switch (status) {
    case "COMPLETED":
      return "badge-completed";
    case "RUNNING":
      return "badge-running";
    case "SUSPENDED":
      return "badge-suspended";
    case "FAILED":
    case "QUARANTINED_NONDETERMINISM":
      return "badge-failed";
    default:
      return "badge-neutral";
  }
}

export function formatApprovalStatus(status: string): string {
  switch (status) {
    case "PENDING":
      return "Pending";
    case "APPROVED":
      return "Approved";
    case "REJECTED":
      return "Rejected";
    case "EXPIRED":
      return "Expired";
    default:
      return status;
  }
}

export function formatDiffStatus(status: string): string {
  switch (status) {
    case "MATCH":
      return "Match";
    case "DIVERGED":
      return "Diverged";
    case "LEFT_ONLY":
      return "Left Only";
    case "RIGHT_ONLY":
      return "Right Only";
    default:
      return status;
  }
}

export function formatTitleWord(value: string): string {
  if (!value) return value;
  return value
    .toLowerCase()
    .split(/[\s_]+/)
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

export function middleTruncate(value: string, head = 8, tail = 5): string {
  if (value.length <= head + tail + 2) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function formatRunDisplayId(run: {
  id: string;
  workflowId: string;
}): { primary: string; secondaryRunId: string | null } {
  const shortId = run.id.slice(0, 8);
  if (run.workflowId.startsWith("shadow:")) {
    const rest = run.workflowId.slice("shadow:".length);
    const displayRest = rest.length > 15 ? middleTruncate(rest, 8, 5) : rest;
    const isRedundant = rest === run.id || rest.startsWith(shortId);
    return {
      primary: `shadow:${displayRest}`,
      secondaryRunId: isRedundant ? null : shortId,
    };
  }

  const primary =
    run.workflowId.length > 34 ? middleTruncate(run.workflowId, 16, 6) : run.workflowId;
  const secondaryRunId = run.workflowId.includes(shortId) ? null : shortId;
  return { primary, secondaryRunId };
}

export function formatRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  const d = new Date(ts);
  const now = new Date(nowMs);
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

const usdFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

export function formatUsdFromCents(cents: number): string {
  return usdFormatter.format(cents / 100);
}

export function parseDollarsToCents(raw: string): number | null {
  const cleaned = raw.trim().replace(/[$,\s]/g, "");
  if (!cleaned) return null;
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100);
}

export function formatIbanDisplay(raw: string): string {
  if (/[^A-Za-z0-9\s]/.test(raw)) {
    return raw;
  }
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  return compact.replace(/(.{4})(?=.)/g, "$1 ");
}

export function normalizeIbanForSubmit(display: string): string {
  return display.replace(/\s+/g, "");
}
