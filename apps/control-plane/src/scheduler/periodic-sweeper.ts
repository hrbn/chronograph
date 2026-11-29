import { sleepAbortable } from "./sleep.js";

/**
 * Shared lifecycle base for periodic background scheduler sweepers (start, stop, abortable loop).
 */
export abstract class PeriodicSweeper {
  private readonly onError: (err: unknown) => void;
  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;

  protected constructor(onError?: (err: unknown) => void) {
    this.onError = onError ?? (() => {});
  }

  /**
   * Executes one sweep iteration and returns the delay in milliseconds before the next tick
   * (return `0` to immediately run the next batch without sleeping).
   */
  protected abstract tick(): Promise<number>;

  protected onTickError(): number {
    return 1_000;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    this.loopPromise = this.loop(this.abortController.signal);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abortController?.abort();
    await this.loopPromise;
    this.loopPromise = null;
    this.abortController = null;
  }

  private async loop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let delayMs: number;
      try {
        delayMs = await this.tick();
      } catch (err) {
        if (!signal.aborted) {
          this.onError(err);
        }
        delayMs = this.onTickError();
      }
      if (delayMs > 0) {
        await sleepAbortable(delayMs, signal);
      }
    }
  }
}
