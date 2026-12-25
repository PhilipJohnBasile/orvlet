// Ordered retry queue for transcript writes (specs/transcript-save-warning.md, row 2602).
//
// A chat must not be blocked by a write that keeps failing: the write is kept in order with the
// messages and parts behind it, the failure is reported once, and the backlog retries with
// exponential backoff until it lands. One runtime's backlog is independent of every other
// conversation's, so a conversation that repeatedly fails to save never blocks a newer one.

export interface TranscriptWriteOperation {
  /** Human-readable kind for logs and tests: "message" or "part". */
  readonly kind: "message" | "part";
  /** Performs the write. It must not enqueue another write itself. */
  run(): Promise<void>;
  /** Called for the first failure and again only after the backlog had drained once. */
  onFailure?(error: unknown): Promise<void>;
}

interface QueueHooks {
  /** Delay before retry number `attempt` (0-based). */
  retryDelayMs?(attempt: number): number;
  schedule?(run: () => void, delayMs: number): unknown;
  cancel?(handle: unknown): void;
}

export const TRANSCRIPT_RETRY_BASE_MS = 500;
export const TRANSCRIPT_RETRY_MAX_MS = 30_000;

export class TranscriptWriteQueue {
  private readonly queue: TranscriptWriteOperation[] = [];
  private timer: unknown;
  private attempt = 0;
  private draining = false;
  private stopped = false;
  private failureReported = false;

  constructor(private readonly hooks: QueueHooks = {}) {}

  /** Writes waiting for a retry, in the order they were made. */
  get pending(): number {
    return this.queue.length;
  }

  /**
   * Saves now when nothing is waiting, or appends to the backlog when a retry is pending so a
   * message is never written after its parts. Resolves after the attempt or after the write was
   * queued; it rejects only for a write that failed immediately and has no queue to retry it
   * (see `write`).
   */
  async write(operation: TranscriptWriteOperation): Promise<boolean> {
    if (this.stopped) {
      // Shutdown owns no more retries; the runtime is closing and the warning already says so.
      try {
        await operation.run();
        return true;
      } catch (error) {
        await operation.onFailure?.(error);
        return false;
      }
    }
    if (this.queue.length > 0 || this.draining) {
      this.queue.push(operation);
      this.scheduleNext();
      return false;
    }
    try {
      await operation.run();
      this.attempt = 0;
      this.failureReported = false;
      return true;
    } catch (error) {
      this.queue.push(operation);
      await this.reportFailure(operation, error);
      this.scheduleNext();
      return false;
    }
  }

  /** Retries the head now (tests and a closing runtime that wants one last attempt). */
  async flush(): Promise<void> {
    if (this.timer !== undefined) this.cancelTimer();
    await this.drain();
  }

  /** Stops retries. A pending backlog is left unsaved; the task's sticky warning already covers it. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) this.cancelTimer();
    this.queue.length = 0;
  }

  private scheduleNext(): void {
    if (this.stopped || this.timer !== undefined || this.draining) return;
    const delay = this.hooks.retryDelayMs?.(this.attempt)
      ?? Math.min(TRANSCRIPT_RETRY_MAX_MS, TRANSCRIPT_RETRY_BASE_MS * 2 ** this.attempt);
    const schedule = this.hooks.schedule ?? ((run, wait) => setTimeout(run, wait));
    this.timer = schedule(() => {
      this.timer = undefined;
      void this.drain();
    }, delay);
  }

  private async drain(): Promise<void> {
    if (this.draining || this.stopped) return;
    this.draining = true;
    try {
      while (this.queue.length > 0 && !this.stopped) {
        const head = this.queue[0]!;
        try {
          await head.run();
        } catch (error) {
          this.attempt += 1;
          await this.reportFailure(head, error);
          break;
        }
        this.queue.shift();
        this.attempt = 0;
        this.failureReported = false;
      }
    } finally {
      this.draining = false;
    }
    if (this.queue.length > 0 && !this.stopped && this.timer === undefined) this.scheduleNext();
  }

  private async reportFailure(operation: TranscriptWriteOperation, error: unknown): Promise<void> {
    // The state event is published once, like the sticky warning; a later failure after a full
    // drain is a new incident and is reported again.
    if (this.failureReported) return;
    this.failureReported = true;
    try {
      await operation.onFailure?.(error);
    } catch {
      // A failed warning must not stop the retry loop.
    }
  }

  private cancelTimer(): void {
    const cancel = this.hooks.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    cancel(this.timer);
    this.timer = undefined;
  }
}
