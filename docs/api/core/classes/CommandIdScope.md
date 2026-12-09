[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@chronograph/core](../README.md) / CommandIdScope

# Class: CommandIdScope

Defined in: [core/src/command-id.ts:3](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/command-id.ts#L3)

## Constructors

### Constructor

```ts
new CommandIdScope(path?): CommandIdScope;
```

Defined in: [core/src/command-id.ts:7](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/command-id.ts#L7)

#### Parameters

| Parameter | Type | Default value |
| ------ | ------ | ------ |
| `path?` | `string` | `"root"` |

#### Returns

`CommandIdScope`

## Properties

| Property | Modifier | Type | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-path"></a> `path` | `readonly` | `string` | [core/src/command-id.ts:4](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/command-id.ts#L4) |

## Methods

### next()

```ts
next(kind, label?): string;
```

Defined in: [core/src/command-id.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/command-id.ts#L11)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `kind` | [`PrimitiveKind`](../type-aliases/PrimitiveKind.md) |
| `label?` | `string` |

#### Returns

`string`

***

### patchId()

```ts
patchId(patchName): string;
```

Defined in: [core/src/command-id.ts:17](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/command-id.ts#L17)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `patchName` | `string` |

#### Returns

`string`

***

### child()

```ts
child(
   combinator, 
   combinatorIndex, 
   branchKey
): CommandIdScope;
```

Defined in: [core/src/command-id.ts:22](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/command-id.ts#L22)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `combinator` | `"all"` \| `"race"` |
| `combinatorIndex` | `number` |
| `branchKey` | `string` |

#### Returns

`CommandIdScope`

***

### nextCombinatorIndex()

```ts
nextCombinatorIndex(combinator): number;
```

Defined in: [core/src/command-id.ts:26](https://github.com/hrbn/workflow-engine/blob/main/packages/core/src/command-id.ts#L26)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `combinator` | `"all"` \| `"race"` |

#### Returns

`number`
