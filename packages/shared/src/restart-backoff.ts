/**
 * Restart policy for supervised child processes (specs/process-lifecycle.md, "Restart backoff and
 * crash-loop stop"). Pure bookkeeping: it performs no I/O and owns no timers; the supervisor asks it
 * how long to wait before the next start and tells it how each process ended.
 *
 * - A process that ran for at least `healthyAfterMs` before it ended resets the policy, so a crash
 *   after a healthy run is restarted at once.
 * - Consecutive fast failures (a process that ended before `healthyAfterMs`) wait 0, then
 *   `initialDelayMs`, doubling up to `maxDelayMs`, with ± `jitterRatio` jitter.
 * - `maxFailuresInWindow` fast failures within `failureWindowMs` stop restarts ("blocked") until
 *   `reset()`. After a reset the next start is allowed at once, and one more fast failure blocks again.
 */
export interface RestartBackoffOptions {
  initialDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  failureWindowMs: number;
  maxFailuresInWindow: number;
  healthyAfterMs: number;
}

export const DEFAULT_RESTART_BACKOFF_OPTIONS: Readonly<RestartBackoffOptions> = Object.freeze({
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  jitterRatio: 0.2,
  failureWindowMs: 60_000,
  maxFailuresInWindow: 5,
  healthyAfterMs: 30_000,
});

export type RestartDecision =
  | { kind: "start"; delayMs: number }
  | { kind: "blocked"; failureCount: number; blockedAt: number };

export interface RestartBackoffExit {
  /** When the process was started (epoch ms). */
  startedAt: number;
  /** When its end was observed (epoch ms); defaults to now. */
  endedAt?: number;
  /** False for a stop the supervisor asked for (quit, idle recycle, reconfiguration). */
  unexpected: boolean;
}

export interface RestartBackoffSnapshot {
  blocked: boolean;
  blockedAt?: number;
  /** Fast failures inside the current window. */
  failureCount: number;
  consecutiveFailures: number;
  notBefore: number;
}

export class RestartBackoff {
  readonly options: Readonly<RestartBackoffOptions>;
  readonly #now: () => number;
  readonly #random: () => number;
  #failures: number[] = [];
  #consecutiveFailures = 0;
  #notBefore = 0;
  #blockedAt: number | undefined;
  #probation = false;

  constructor(
    options: Partial<RestartBackoffOptions> = {},
    clock: { now?: () => number; random?: () => number } = {},
  ) {
    const merged = { ...DEFAULT_RESTART_BACKOFF_OPTIONS, ...definedOnly(options) };
    this.options = Object.freeze({
      initialDelayMs: Math.max(0, merged.initialDelayMs),
      maxDelayMs: Math.max(0, merged.maxDelayMs),
      jitterRatio: Math.min(1, Math.max(0, merged.jitterRatio)),
      failureWindowMs: Math.max(0, merged.failureWindowMs),
      maxFailuresInWindow: Math.max(1, Math.floor(merged.maxFailuresInWindow)),
      healthyAfterMs: Math.max(0, merged.healthyAfterMs),
    });
    this.#now = clock.now ?? Date.now;
    this.#random = clock.random ?? Math.random;
  }

  get blocked(): boolean {
    return this.#blockedAt !== undefined;
  }

  /** Whether a start may happen now, and after how long. */
  nextStart(): RestartDecision {
    if (this.#blockedAt !== undefined) {
      return { kind: "blocked", failureCount: this.#failures.length, blockedAt: this.#blockedAt };
    }
    return { kind: "start", delayMs: Math.max(0, this.#notBefore - this.#now()) };
  }

  /** Records how a started process ended. Returns true when this exit blocked further restarts. */
  recordExit(exit: RestartBackoffExit): boolean {
    const endedAt = exit.endedAt ?? this.#now();
    const uptime = Math.max(0, endedAt - exit.startedAt);
    if (uptime >= this.options.healthyAfterMs) {
      this.#clearHistory();
      // A crash after a healthy run restarts at once.
      return false;
    }
    if (!exit.unexpected) return false;
    if (this.#blockedAt !== undefined) return false;
    this.#failures = this.#failures.filter((at) => endedAt - at < this.options.failureWindowMs);
    this.#failures.push(endedAt);
    this.#consecutiveFailures += 1;
    if (this.#probation || this.#failures.length >= this.options.maxFailuresInWindow) {
      this.#blockedAt = endedAt;
      this.#probation = false;
      return true;
    }
    this.#notBefore = endedAt + this.#delayFor(this.#consecutiveFailures);
    return false;
  }

  /** The user asked to try again: allow one start now; a fast failure of it blocks again. */
  reset(): void {
    const wasBlocked = this.#blockedAt !== undefined;
    this.#clearHistory();
    this.#probation = wasBlocked;
  }

  snapshot(): RestartBackoffSnapshot {
    return {
      blocked: this.#blockedAt !== undefined,
      ...(this.#blockedAt !== undefined ? { blockedAt: this.#blockedAt } : {}),
      failureCount: this.#failures.length,
      consecutiveFailures: this.#consecutiveFailures,
      notBefore: this.#notBefore,
    };
  }

  #clearHistory(): void {
    this.#failures = [];
    this.#consecutiveFailures = 0;
    this.#notBefore = 0;
    this.#blockedAt = undefined;
    this.#probation = false;
  }

  /** 0 for the first failure, then initialDelayMs · 2^(n-2), capped, with jitter. */
  #delayFor(consecutiveFailures: number): number {
    if (consecutiveFailures <= 1) return 0;
    const exponent = Math.min(consecutiveFailures - 2, 30);
    const base = Math.min(this.options.maxDelayMs, this.options.initialDelayMs * 2 ** exponent);
    const jitter = 1 + this.options.jitterRatio * (2 * this.#random() - 1);
    return Math.round(Math.min(this.options.maxDelayMs, base * jitter));
  }
}

/** Waits `delayMs`, rejecting with the signal's reason if it is aborted first. */
export function waitForRestartDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("The restart was cancelled.");
}

function definedOnly(options: Partial<RestartBackoffOptions>): Partial<RestartBackoffOptions> {
  return Object.fromEntries(
    Object.entries(options).filter(([, value]) => typeof value === "number" && Number.isFinite(value)),
  ) as Partial<RestartBackoffOptions>;
}
