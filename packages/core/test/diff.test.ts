import { describe, expect, it } from "vitest";
import { defaultPayloadCodec, type WorkflowEvent } from "@chronograph/protocol";
import { diffWorkflowHistories } from "../src/index.js";

describe("@chronograph/core diffWorkflowHistories", () => {
  it("aligns matching, diverged, left-only, and right-only events by (commandId, eventType)", () => {
    const base = {
      runId: "r1",
      tenantId: "t1",
      scheduledSeq: 2,
      workerBuildId: "v1",
      traceContext: null,
      createdAt: "2026-12-22T00:00:00.000Z",
    };
    const left: WorkflowEvent[] = [
      {
        ...base,
        seq: 3,
        eventType: "ACTIVITY_COMPLETED",
        commandId: "root/act:0:fetch",
        payload: { activityName: "fetch", output: defaultPayloadCodec.encode({ amt: 100 }) },
      },
      {
        ...base,
        seq: 4,
        eventType: "ACTIVITY_FAILED",
        commandId: "root/act:1:pay",
        payload: {
          activityName: "pay",
          error: { name: "Error", message: "boom", code: "ERR", retryable: false },
        },
      },
    ];
    const right: WorkflowEvent[] = [
      {
        ...base,
        runId: "r2",
        seq: 3,
        eventType: "ACTIVITY_COMPLETED",
        commandId: "root/act:0:fetch",
        payload: { activityName: "fetch", output: defaultPayloadCodec.encode({ amt: 200 }) },
      },
      {
        ...base,
        runId: "r2",
        seq: 4,
        eventType: "ACTIVITY_COMPLETED",
        commandId: "root/act:1:pay",
        payload: { activityName: "pay", output: defaultPayloadCodec.encode({ tx: "ok" }) },
      },
    ];

    const entries = diffWorkflowHistories(left, right);
    expect(entries.map((e) => [e.commandId, e.eventType, e.status])).toEqual([
      ["root/act:0:fetch", "ACTIVITY_COMPLETED", "DIVERGED"],
      ["root/act:1:pay", "ACTIVITY_FAILED", "LEFT_ONLY"],
      ["root/act:1:pay", "ACTIVITY_COMPLETED", "RIGHT_ONLY"],
    ]);
  });
});
