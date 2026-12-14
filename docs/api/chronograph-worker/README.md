[**Chronograph API Reference**](../README.md)

***

[Chronograph API Reference](../README.md) / @hrbn/chronograph-worker

# @hrbn/chronograph-worker

## Classes

| Class | Description |
| ------ | ------ |
| [HttpWorkerTransport](classes/HttpWorkerTransport.md) | - |
| [ChronographWorker](classes/ChronographWorker.md) | - |

## Interfaces

| Interface | Description |
| ------ | ------ |
| [ExecuteActivityOptions](interfaces/ExecuteActivityOptions.md) | - |
| [WorkerTransport](interfaces/WorkerTransport.md) | - |
| [ClientCredentialsAuthOptions](interfaces/ClientCredentialsAuthOptions.md) | - |
| [WorkerAuthProvider](interfaces/WorkerAuthProvider.md) | - |
| [HttpWorkerTransportOptions](interfaces/HttpWorkerTransportOptions.md) | - |
| [ChronographWorkerOptions](interfaces/ChronographWorkerOptions.md) | - |

## Functions

| Function | Description |
| ------ | ------ |
| [normalizeActivityError](functions/normalizeActivityError.md) | - |
| [executeActivityTask](functions/executeActivityTask.md) | - |
| [createClientCredentialsAuthProvider](functions/createClientCredentialsAuthProvider.md) | Exchanges worker client credentials at POST /v1/worker/auth/token for short-lived Ed25519 JWTs and proactively refreshes in the background at <= 75% TTL so long-running activities stay authenticated. |
