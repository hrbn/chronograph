[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-core](../README.md) / replayWorkflowTurn

# Function: replayWorkflowTurn()

```ts
function replayWorkflowTurn(opts): Promise<ReplayTurnResult>;
```

Defined in: [core/src/replayer.ts:115](https://github.com/hrbn/chronograph/blob/main/packages/core/src/replayer.ts#L115)

Deterministic microtask-quiescence turn runner.
- Never throws to suspend: pending primitives return unsettled Promises.
- Replays recorded history in turn-batch order, draining microtasks between batches.
- Verifies (command_id, command_type, target_name) against recorded intent events per branch scope.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | [`ReplayTurnOptions`](../interfaces/ReplayTurnOptions.md) |

## Returns

`Promise`\<[`ReplayTurnResult`](../type-aliases/ReplayTurnResult.md)\>
