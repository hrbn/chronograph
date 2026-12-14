[**Chronograph API Reference**](../README.md)

***

[Chronograph API Reference](../README.md) / @hrbn/chronograph-core

# @hrbn/chronograph-core

## Classes

| Class | Description |
| ------ | ------ |
| [CommandIdScope](classes/CommandIdScope.md) | - |
| [ContinueAsNewSignal](classes/ContinueAsNewSignal.md) | - |

## Interfaces

| Interface | Description |
| ------ | ------ |
| [ReplayTurnOptions](interfaces/ReplayTurnOptions.md) | - |
| [ActivityDescriptor](interfaces/ActivityDescriptor.md) | - |
| [ActivityCallOptions](interfaces/ActivityCallOptions.md) | - |
| [StandardSchemaLike](interfaces/StandardSchemaLike.md) | - |
| [WaitForSignalOptions](interfaces/WaitForSignalOptions.md) | - |
| [WaitForApprovalOptions](interfaces/WaitForApprovalOptions.md) | - |
| [ApprovalResult](interfaces/ApprovalResult.md) | - |
| [WorkflowContext](interfaces/WorkflowContext.md) | - |

## Type Aliases

| Type Alias | Description |
| ------ | ------ |
| [PrimitiveKind](type-aliases/PrimitiveKind.md) | - |
| [ReplayTurnResult](type-aliases/ReplayTurnResult.md) | - |
| [DurationInput](type-aliases/DurationInput.md) | - |

## Functions

| Function | Description |
| ------ | ------ |
| [parseDurationMs](functions/parseDurationMs.md) | - |
| [diffWorkflowHistories](functions/diffWorkflowHistories.md) | Aligns two workflow event streams by (commandId, eventType) and highlights exact matching, diverged, left-only, and right-only entries for the Fork Diff Viewer. |
| [replayWorkflowTurn](functions/replayWorkflowTurn.md) | Deterministic microtask-quiescence turn runner. - Never throws to suspend: pending primitives return unsettled Promises. - Replays recorded history in turn-batch order, draining microtasks between batches. - Verifies (command_id, command_type, target_name) against recorded intent events per branch scope. |
