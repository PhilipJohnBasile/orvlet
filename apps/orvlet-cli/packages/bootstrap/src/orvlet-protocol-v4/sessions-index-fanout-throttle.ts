// Modified from upstream v3.14.3 (Apache-2.0; attribution in Orvlet NOTICE.md).
//
// Throttle for high-frequency events fanned out to the tasks index. Pure scheduling: the window
// state and timers live here; the caller injects `publish`, and the gateway keeps only the call site.
//
// Workflow progress events update the session record; publishing the summary for each one would
// make the Host and the renderer recompute the task list at engine-event rate. Progress updates in a
// window are therefore merged (specs/dynamic-workflows.md, "Task index publishing during workflow
// progress").

/** Fan-out window for workflow progress: updates in a window merge into one publish (at most 4 Hz). */
export const WORKFLOW_PROGRESS_INDEX_FANOUT_MS = 250;

/** Timer handles are opaque to the scheduling logic (setTimeout by default, injectable for tests). */
export type FanoutTimerHandle = unknown;

export interface SessionsIndexFanoutThrottleOptions {
  /** Publish a session's current summary to the tasks index. */
  publish: (sessionId: string) => void;
  windowMs?: number;
  setTimer?: (callback: () => void, delayMs: number) => FanoutTimerHandle;
  clearTimer?: (handle: FanoutTimerHandle) => void;
}

interface WindowState {
  /** Whether progress arrived in this window and is not yet published. */
  pending: boolean;
  handle: FanoutTimerHandle;
}

function defaultSetTimer(callback: () => void, delayMs: number): FanoutTimerHandle {
  const timer = setTimeout(callback, delayMs);
  // A throttle window must not keep the CLI process alive.
  timer.unref?.();
  return timer;
}

function defaultClearTimer(handle: FanoutTimerHandle): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/**
 * Leading and trailing window throttle, one window per session: the first request after quiet
 * publishes immediately and opens a window; later requests in the window only mark it pending and
 * are merged into one publish when the window ends. A window that ends with a pending update
 * publishes and opens the next window, so a burst gets at most one publish per window; a window
 * that ends without one closes, and the next request is a leading edge again.
 */
export class SessionsIndexFanoutThrottle {
  private readonly windows = new Map<string, WindowState>();
  private readonly publish: (sessionId: string) => void;
  private readonly windowMs: number;
  private readonly setTimer: (callback: () => void, delayMs: number) => FanoutTimerHandle;
  private readonly clearTimer: (handle: FanoutTimerHandle) => void;

  constructor(options: SessionsIndexFanoutThrottleOptions) {
    this.publish = options.publish;
    this.windowMs = options.windowMs ?? WORKFLOW_PROGRESS_INDEX_FANOUT_MS;
    this.setTimer = options.setTimer ?? defaultSetTimer;
    this.clearTimer = options.clearTimer ?? defaultClearTimer;
  }

  /** Publish request for a high-frequency event: immediate (leading) or merged (trailing). */
  request(sessionId: string): void {
    const open = this.windows.get(sessionId);
    if (open) {
      open.pending = true;
      return;
    }
    this.openWindow(sessionId);
    this.publish(sessionId);
  }

  /**
   * Any immediate publish (a non-progress event, a hydration publish) already carries the merged
   * progress, so it satisfies the pending trailing publish: clear `pending` and keep the window.
   */
  notePublished(sessionId: string): void {
    const open = this.windows.get(sessionId);
    if (open) open.pending = false;
  }

  /** Session runtime cleanup: the window timer goes with it. */
  clearSession(sessionId: string): void {
    const open = this.windows.get(sessionId);
    if (!open) return;
    this.clearTimer(open.handle);
    this.windows.delete(sessionId);
  }

  /** Gateway disposal: clear every window timer. */
  clear(): void {
    for (const open of this.windows.values()) this.clearTimer(open.handle);
    this.windows.clear();
  }

  private openWindow(sessionId: string): void {
    this.windows.set(sessionId, {
      pending: false,
      handle: this.setTimer(() => this.onWindowElapsed(sessionId), this.windowMs),
    });
  }

  private onWindowElapsed(sessionId: string): void {
    const open = this.windows.get(sessionId);
    if (!open) return;
    if (!open.pending) {
      // No progress in this window: close it; the next progress event publishes immediately.
      this.windows.delete(sessionId);
      return;
    }
    // Open the next window before publishing: publish calls back into notePublished, which must
    // see the new window's state.
    open.pending = false;
    open.handle = this.setTimer(() => this.onWindowElapsed(sessionId), this.windowMs);
    this.publish(sessionId);
  }
}
