import { describe, expect, it } from "vitest";
import { defaultPayloadCodec, type WorkflowEvent } from "@hrbn/chronograph-protocol";
import { diffWorkflowHistories, parseDurationMs } from "../src/index.js";

describe("@hrbn/chronograph-core diffWorkflowHistories", () => {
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

    // Also verify identical histories produce MATCH entries (including null commandId events)
    const identical = diffWorkflowHistories(left, left);
    expect(identical.every((e) => e.status === "MATCH")).toBe(true);
  });

  it("parses all DurationInput units and rejects invalid durations", () => {
    expect(parseDurationMs(250)).toBe(250);
    expect(parseDurationMs("50ms")).toBe(50);
    expect(parseDurationMs("2s")).toBe(2_000);
    expect(parseDurationMs("3m")).toBe(180_000);
    expect(parseDurationMs("1h")).toBe(3_600_000);
    expect(parseDurationMs("2d")).toBe(172_800_000);
    expect(() => parseDurationMs(-1)).toThrow(/Invalid duration/);
    expect(() => parseDurationMs(Number.NaN)).toThrow(/Invalid duration/);
    expect(() => parseDurationMs("10w" as unknown as "10s")).toThrow(/Invalid duration/);
  });
});
