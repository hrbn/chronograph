[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-sdk](../README.md) / pg-tx

# pg-tx

## Interfaces

| Interface | Description |
| ------ | ------ |
| [SqlExecutor](interfaces/SqlExecutor.md) | Minimal driver-agnostic SQL transaction executor interface. Compatible with node-postgres (`pg.PoolClient`), Kysely transactions, Drizzle, etc. |
| [StartTxOptions](interfaces/StartTxOptions.md) | - |
| [SignalTxOptions](interfaces/SignalTxOptions.md) | - |

## Functions

| Function | Description |
| ------ | ------ |
| [fromPg](functions/fromPg.md) | - |
| [fromKysely](functions/fromKysely.md) | - |
| [startWorkflowInTx](functions/startWorkflowInTx.md) | Initiates a workflow inside the caller's existing PostgreSQL transaction via SECURITY DEFINER function `chronograph.start_run_v1` (zero dual-writes). |
| [signalWorkflowInTx](functions/signalWorkflowInTx.md) | Sends a workflow signal inside the caller's existing PostgreSQL transaction via SECURITY DEFINER function `chronograph.signal_run_v1` (lock-free pending_signals inbox). |
