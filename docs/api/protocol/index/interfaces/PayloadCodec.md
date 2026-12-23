[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/protocol](../../README.md) / [index](../README.md) / PayloadCodec

# Interface: PayloadCodec

Defined in: [codec.ts:31](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/codec.ts#L31)

## Methods

### encode()

```ts
encode(value): EncodedPayload;
```

Defined in: [codec.ts:32](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/codec.ts#L32)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `unknown` |

#### Returns

[`EncodedPayload`](EncodedPayload.md)

***

### decode()

```ts
decode<T>(encoded): T;
```

Defined in: [codec.ts:33](https://github.com/hrbn/workflow-engine/blob/main/packages/protocol/src/codec.ts#L33)

#### Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-t"></a> `T` | `unknown` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `encoded` | [`EncodedPayload`](EncodedPayload.md) |

#### Returns

`T`
