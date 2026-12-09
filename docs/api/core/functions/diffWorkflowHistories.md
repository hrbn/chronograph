[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@chronograph/core](../README.md) / diffWorkflowHistories

# Function: diffWorkflowHistories()

```ts
function diffWorkflowHistories(left, right): DiffEntry[];
```

Defined in: [core/src/diff.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/diff.ts#L11)

Aligns two workflow event streams by (commandId, eventType) and highlights
exact matching, diverged, left-only, and right-only entries for the Fork Diff Viewer.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `left` | [`WorkflowEvent`](../../protocol/index/type-aliases/WorkflowEvent.md)[] |
| `right` | [`WorkflowEvent`](../../protocol/index/type-aliases/WorkflowEvent.md)[] |

## Returns

[`DiffEntry`](../../protocol/index/interfaces/DiffEntry.md)[]
