[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@hrbn/chronograph-sdk](../../README.md) / [pg-tx](../README.md) / SignalTxOptions

# Interface: SignalTxOptions

Defined in: [sdk/src/pg-tx.ts:54](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L54)

## Properties

| Property | Type | Defined in |
| ------ | ------ | ------ |
| <a id="property-tx"></a> `tx` | [`SqlExecutor`](SqlExecutor.md) | [sdk/src/pg-tx.ts:55](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L55) |
| <a id="property-tenantid"></a> `tenantId` | `string` | [sdk/src/pg-tx.ts:56](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L56) |
| <a id="property-namespace"></a> `namespace?` | `string` | [sdk/src/pg-tx.ts:57](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L57) |
| <a id="property-idempotencykey"></a> `idempotencyKey` | `string` | [sdk/src/pg-tx.ts:58](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L58) |
| <a id="property-tracecontext"></a> `traceContext?` | \| [`TraceContext`](../../../chronograph-protocol/index/interfaces/TraceContext.md) \| `null` | [sdk/src/pg-tx.ts:59](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L59) |
| <a id="property-codec"></a> `codec?` | [`PayloadCodec`](../../../chronograph-protocol/index/interfaces/PayloadCodec.md) | [sdk/src/pg-tx.ts:60](https://github.com/hrbn/chronograph/blob/main/packages/sdk/src/pg-tx.ts#L60) |
