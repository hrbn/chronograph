import { describe, expect, it } from "vitest";
import { resolveExpiredLease } from "../src/repositories/timers.js";

const liveTask = {
  cancel_requested: false,
  max_attempts: 3,
  runStatus: "RUNNING",
} as const;

describe("resolveExpiredLease", () => {
  it("reclaims an expired WORKFLOW_TURN at and past max_attempts, so crashed workers never fail the run", () => {
    for (const attempt of [1, 3, 4, 50]) {
      expect(resolveExpiredLease({ ...liveTask, task_type: "WORKFLOW_TURN", attempt })).toBe("RECLAIM");
      expect(
        resolveExpiredLease({ ...liveTask, task_type: "WORKFLOW_TURN", attempt, runStatus: "SUSPENDED" }),
      ).toBe("RECLAIM");
    }
  });

  it("reclaims an ACTIVITY below max_attempts and dead-letters it once attempts are used up", () => {
    expect(resolveExpiredLease({ ...liveTask, task_type: "ACTIVITY", attempt: 2 })).toBe("RECLAIM");
    expect(resolveExpiredLease({ ...liveTask, task_type: "ACTIVITY", attempt: 3 })).toBe("DEAD_LETTER");
  });

  it("retires canceled tasks and tasks of terminal runs", () => {
    for (const task_type of ["WORKFLOW_TURN", "ACTIVITY"] as const) {
      expect(resolveExpiredLease({ ...liveTask, task_type, attempt: 1, cancel_requested: true })).toBe("RETIRE");
      for (const runStatus of ["COMPLETED", "FAILED", "CANCELED", "CONTINUED_AS_NEW"] as const) {
        expect(resolveExpiredLease({ ...liveTask, task_type, attempt: 1, runStatus })).toBe("RETIRE");
      }
    }
  });

  it("retires a turn on a quarantined run but keeps its in-flight activity", () => {
    const quarantined = { ...liveTask, runStatus: "QUARANTINED_NONDETERMINISM" } as const;
    expect(resolveExpiredLease({ ...quarantined, task_type: "WORKFLOW_TURN", attempt: 1 })).toBe("RETIRE");
    expect(resolveExpiredLease({ ...quarantined, task_type: "ACTIVITY", attempt: 1 })).toBe("RECLAIM");
    expect(resolveExpiredLease({ ...quarantined, task_type: "ACTIVITY", attempt: 3 })).toBe("DEAD_LETTER");
  });
});
