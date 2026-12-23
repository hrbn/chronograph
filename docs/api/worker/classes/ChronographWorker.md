[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@chronograph/worker](../README.md) / ChronographWorker

# Class: ChronographWorker

Defined in: [worker/src/worker.ts:40](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L40)

## Constructors

### Constructor

```ts
new ChronographWorker(opts): ChronographWorker;
```

Defined in: [worker/src/worker.ts:63](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L63)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | [`ChronographWorkerOptions`](../interfaces/ChronographWorkerOptions.md) |

#### Returns

`ChronographWorker`

## Methods

### start()

```ts
start(): void;
```

Defined in: [worker/src/worker.ts:86](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L86)

#### Returns

`void`

***

### stop()

```ts
stop(): Promise<void>;
```

Defined in: [worker/src/worker.ts:99](https://github.com/hrbn/workflow-engine/blob/main/packages/worker/src/worker.ts#L99)

#### Returns

`Promise`\<`void`\>
