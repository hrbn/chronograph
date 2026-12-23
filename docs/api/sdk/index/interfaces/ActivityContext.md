[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [index](../README.md) / ActivityContext

# Interface: ActivityContext

Defined in: [sdk/src/define.ts:4](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L4)

## Properties

| Property | Modifier | Type | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-idempotencykey"></a> `idempotencyKey` | `readonly` | `string` | [sdk/src/define.ts:5](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L5) |
| <a id="property-attempt"></a> `attempt` | `readonly` | `number` | [sdk/src/define.ts:6](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L6) |
| <a id="property-runid"></a> `runId` | `readonly` | `string` | [sdk/src/define.ts:7](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L7) |
| <a id="property-scheduledseq"></a> `scheduledSeq` | `readonly` | `number` | [sdk/src/define.ts:8](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L8) |
| <a id="property-signal"></a> `signal` | `readonly` | `AbortSignal` | [sdk/src/define.ts:9](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L9) |

## Methods

### heartbeat()

```ts
heartbeat(progress?): Promise<void>;
```

Defined in: [sdk/src/define.ts:10](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/define.ts#L10)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `progress?` | `unknown` |

#### Returns

`Promise`\<`void`\>
