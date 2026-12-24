[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-worker](../README.md) / createClientCredentialsAuthProvider

# Function: createClientCredentialsAuthProvider()

```ts
function createClientCredentialsAuthProvider(opts): WorkerAuthProvider;
```

Defined in: [worker/src/transport.ts:43](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/transport.ts#L43)

Exchanges worker client credentials at POST /v1/worker/auth/token for short-lived Ed25519 JWTs
and proactively refreshes in the background at <= 75% TTL so long-running activities stay authenticated.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | [`ClientCredentialsAuthOptions`](../interfaces/ClientCredentialsAuthOptions.md) |

## Returns

[`WorkerAuthProvider`](../interfaces/WorkerAuthProvider.md)
