/**
 * A settings page that waits on a Host read shows "Loading" only for a bounded time. When the first
 * read has not settled by the deadline, the page shows an actionable error with Retry instead of an
 * endless loading state. The read itself is not cancelled or retried automatically: a late answer
 * still replaces the error.
 */
export const SETTINGS_FIRST_LOAD_DEADLINE_MS = 15_000;

export class SettingsLoadTimeoutError extends Error {
  constructor(what: string, deadlineMs: number) {
    super(
      `${what} did not load within ${Math.round(deadlineMs / 1000)} seconds. The local Host may still be starting. Retry, or restart Orvlet if this keeps happening.`,
    );
    this.name = "SettingsLoadTimeoutError";
  }
}

/**
 * Calls `onDeadline` once if `settled()` is still false after `deadlineMs`. Returns a disposer that
 * cancels the timer.
 */
export function startSettingsLoadDeadline(
  settled: () => boolean,
  onDeadline: () => void,
  deadlineMs: number = SETTINGS_FIRST_LOAD_DEADLINE_MS,
  timers: {
    setTimeout: (callback: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
  } = {
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
): () => void {
  const handle = timers.setTimeout(() => {
    if (!settled()) onDeadline();
  }, deadlineMs);
  return () => timers.clearTimeout(handle);
}
