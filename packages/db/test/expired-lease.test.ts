import { describe, expect, it } from "vitest";
import { resolveExpiredLease } from "../src/repositories/timers.js";

// WORKFLOW_TURN rows take the task_queue.max_attempts column default (migration 009).
const liveTurn = {
  task_type: "WORKFLOW_TURN",
  cancel_requested: false,
  max_attempts: 10,
  runStatus: "RUNNING",
} as const;
const liveActivity = { ...liveTurn, task_type: "ACTIVITY", max_attempts: 3 } as const;

describe("resolveExpiredLease", () => {
  it("reclaims an expired WORKFLOW_TURN until its attempts are used up, then dead-letters it", () => {
    for (const attempt of [1, 3, 4, 9]) {
      expect(resolveExpiredLease({ ...liveTurn, attempt })).toBe("RECLAIM");
      expect(resolveExpiredLease({ ...liveTurn, attempt, runStatus: "SUSPENDED" })).toBe("RECLAIM");
    }
    for (const attempt of [10, 11]) {
      expect(resolveExpiredLease({ ...liveTurn, attempt })).toBe("DEAD_LETTER");
    }
  });

  it("reclaims an ACTIVITY below max_attempts and dead-letters it once attempts are used up", () => {
    expect(resolveExpiredLease({ ...liveActivity, attempt: 2 })).toBe("RECLAIM");
    expect(resolveExpiredLease({ ...liveActivity, attempt: 3 })).toBe("DEAD_LETTER");
  });

  it("retires canceled tasks and tasks of terminal runs", () => {
    for (const task of [liveTurn, liveActivity]) {
      expect(resolveExpiredLease({ ...task, attempt: 1, cancel_requested: true })).toBe("RETIRE");
      for (const runStatus of ["COMPLETED", "FAILED", "CANCELED", "CONTINUED_AS_NEW"] as const) {
        expect(resolveExpiredLease({ ...task, attempt: 1, runStatus })).toBe("RETIRE");
      }
    }
  });

  it("retires a turn on a quarantined run but keeps its in-flight activity", () => {
    const runStatus = "QUARANTINED_NONDETERMINISM";
    expect(resolveExpiredLease({ ...liveTurn, runStatus, attempt: 1 })).toBe("RETIRE");
    expect(resolveExpiredLease({ ...liveTurn, runStatus, attempt: 10 })).toBe("RETIRE");
    expect(resolveExpiredLease({ ...liveActivity, runStatus, attempt: 1 })).toBe("RECLAIM");
    expect(resolveExpiredLease({ ...liveActivity, runStatus, attempt: 3 })).toBe("DEAD_LETTER");
  });
});
