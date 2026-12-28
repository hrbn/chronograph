[**Chronograph API Reference**](../../README.md)

***

[Chronograph API Reference](../../README.md) / [@hrbn/chronograph-worker](../README.md) / ChronographWorker

# Class: ChronographWorker

Defined in: [worker/src/worker.ts:41](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/worker.ts#L41)

## Constructors

### Constructor

```ts
new ChronographWorker(opts): ChronographWorker;
```

Defined in: [worker/src/worker.ts:64](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/worker.ts#L64)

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

Defined in: [worker/src/worker.ts:87](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/worker.ts#L87)

#### Returns

`void`

***

### stop()

```ts
stop(): Promise<void>;
```

Defined in: [worker/src/worker.ts:100](https://github.com/hrbn/chronograph/blob/main/packages/worker/src/worker.ts#L100)

#### Returns

`Promise`\<`void`\>
