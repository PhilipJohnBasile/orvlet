// A value with a version number that long-polling requests can wait on (specs/remote-control.md,
// "HTTP API": snapshot delivery, no event stream). Pure apart from timers.

export class VersionedValue<T> {
  private version = 1;
  private value: T;
  private readonly waiters = new Set<() => void>();

  constructor(
    initial: T,
    private readonly equals: (left: T, right: T) => boolean = (left, right) =>
      JSON.stringify(left) === JSON.stringify(right),
  ) {
    this.value = initial;
  }

  get(): { version: number; value: T } {
    return { version: this.version, value: this.value };
  }

  /** Replaces the value; an equal value keeps the version, so waiting clients are not woken. */
  set(value: T): void {
    if (this.equals(this.value, value)) return;
    this.value = value;
    this.version += 1;
    for (const wake of Array.from(this.waiters)) wake();
  }

  /** Wakes every waiter without a new value (the listener is closing). */
  release(): void {
    for (const wake of Array.from(this.waiters)) wake();
  }

  /**
   * Resolves at once unless `after` is exactly the current version (a client from before a restart
   * or with a bad number gets the current value); otherwise when the value changes, the timeout
   * passes or the signal aborts.
   */
  wait(after: number | null, timeoutMs: number, signal: AbortSignal): Promise<void> {
    if (after !== this.version || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}
