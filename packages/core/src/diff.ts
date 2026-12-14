import type { DiffEntry, WorkflowEvent } from "@hrbn/chronograph-protocol";

function eventAlignmentKey(ev: WorkflowEvent): string {
  return ev.commandId ? `${ev.commandId}::${ev.eventType}` : `seq:${ev.seq}::${ev.eventType}`;
}

/**
 * Aligns two workflow event streams by (commandId, eventType) and highlights
 * exact matching, diverged, left-only, and right-only entries for the Fork Diff Viewer.
 */
export function diffWorkflowHistories(
  left: WorkflowEvent[],
  right: WorkflowEvent[],
): DiffEntry[] {
  const leftFiltered = left.filter(
    (e) => e.eventType !== "WORKFLOW_TURN_STARTED" && e.eventType !== "WORKFLOW_TURN_COMPLETED",
  );
  const rightFiltered = right.filter(
    (e) => e.eventType !== "WORKFLOW_TURN_STARTED" && e.eventType !== "WORKFLOW_TURN_COMPLETED",
  );

  const rightByKey = new Map<string, WorkflowEvent>();
  for (const r of rightFiltered) {
    rightByKey.set(eventAlignmentKey(r), r);
  }

  const matchedRightKeys = new Set<string>();
  const entries: DiffEntry[] = [];

  for (const l of leftFiltered) {
    const key = eventAlignmentKey(l);
    const r = rightByKey.get(key);
    if (!r) {
      entries.push({
        status: "LEFT_ONLY",
        commandId: l.commandId,
        eventType: l.eventType,
        leftEvent: l,
        rightEvent: null,
      });
      continue;
    }
    matchedRightKeys.add(key);
    const samePayload = JSON.stringify(l.payload) === JSON.stringify(r.payload);
    entries.push({
      status: samePayload ? "MATCH" : "DIVERGED",
      commandId: l.commandId,
      eventType: l.eventType,
      leftEvent: l,
      rightEvent: r,
    });
  }

  for (const r of rightFiltered) {
    const key = eventAlignmentKey(r);
    if (matchedRightKeys.has(key)) continue;
    entries.push({
      status: "RIGHT_ONLY",
      commandId: r.commandId,
      eventType: r.eventType,
      leftEvent: null,
      rightEvent: r,
    });
  }

  return entries;
}
