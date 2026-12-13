import { describe, expect, it } from "vitest";
import {
  formatApprovalStatus,
  formatDiffStatus,
  formatRelativeTime,
  formatRunDisplayId,
  formatRunStatus,
  formatTitleWord,
  middleTruncate,
  runStatusBadgeClass,
} from "../src/lib/format";

describe("web formatting utilities", () => {
  it("maps run statuses to title case and non-conflicting badge classes", () => {
    expect(formatRunStatus("COMPLETED")).toBe("Completed");
    expect(formatRunStatus("RUNNING")).toBe("Running");
    expect(formatRunStatus("SUSPENDED")).toBe("Suspended");
    expect(formatRunStatus("FAILED")).toBe("Failed");
    expect(formatRunStatus("QUARANTINED_NONDETERMINISM")).toBe("Quarantined");
    expect(formatRunStatus("CANCELED")).toBe("Canceled");

    expect(runStatusBadgeClass("COMPLETED")).toBe("badge-completed");
    expect(runStatusBadgeClass("RUNNING")).toBe("badge-running");
    expect(runStatusBadgeClass("SUSPENDED")).toBe("badge-suspended");
    expect(runStatusBadgeClass("FAILED")).toBe("badge-failed");
    expect(runStatusBadgeClass("CANCELED")).toBe("badge-neutral");
  });

  it("formats approval, diff, and worker statuses without ALL CAPS", () => {
    expect(formatApprovalStatus("PENDING")).toBe("Pending");
    expect(formatApprovalStatus("APPROVED")).toBe("Approved");
    expect(formatApprovalStatus("REJECTED")).toBe("Rejected");
    expect(formatDiffStatus("DIVERGED")).toBe("Diverged");
    expect(formatDiffStatus("LEFT_ONLY")).toBe("Left Only");
    expect(formatDiffStatus("RIGHT_ONLY")).toBe("Right Only");
    expect(formatTitleWord("RUNNING")).toBe("Running");
  });

  it("middle-truncates long hashes and omits redundant UUID tails on shadow runs", () => {
    expect(middleTruncate("1166fc3532c44a4aa911ee15aab2550d")).toBe("1166fc35…2550d");
    expect(middleTruncate("short-id")).toBe("short-id");

    const shadow = formatRunDisplayId({
      id: "2743fe1a-1234-4abc-8def-998877665544",
      workflowId: "shadow:2743fe1a-1234-4abc-8def-998877665544",
    });
    expect(shadow.primary).toBe("shadow:2743fe1a…65544");
    expect(shadow.secondaryRunId).toBeNull();

    const live = formatRunDisplayId({
      id: "2743fe1a-1234-4abc-8def-998877665544",
      workflowId: "payout-inv-bad-2836-4705",
    });
    expect(live.primary).toBe("payout-inv-bad-2836-4705");
    expect(live.secondaryRunId).toBe("2743fe1a");
  });

  it("formats relative timestamps concisely", () => {
    const now = Date.parse("2026-12-23T16:30:00Z");
    expect(formatRelativeTime("2026-12-23T16:29:58Z", now)).toBe("just now");
    expect(formatRelativeTime("2026-12-23T16:29:30Z", now)).toBe("30s ago");
    expect(formatRelativeTime("2026-12-23T16:28:00Z", now)).toBe("2m ago");
    expect(formatRelativeTime("2026-12-23T13:30:00Z", now)).toBe("3h ago");
    expect(formatRelativeTime("2026-12-21T16:30:00Z", now)).toBe("2d ago");
  });
});
