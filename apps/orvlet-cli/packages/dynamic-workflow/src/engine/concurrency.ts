/**
 * Adaptive combined controller: a pure AIMD state machine over a single provider key.
 *
 * Strict purity discipline: no reading the clock, no I/O — `now` (ms since epoch) is passed in by all callers; this type only answers
 * "what the current cap value is, whether admission is allowed, and what this signal caps" — whoever signs, signs. Process-level bootstrap
 * controller lives outside the package.
 *
 * The unit is the **model request** (each attempt; `inFlight` = number of requests admitted but not yet released).
 * not the number of ask levels — a subagent has at most one request in flight at a time, so "≤ N requests" and "≤ N agents running" are not the same.
 *
 * Debounce **epoch**: each entry records the epoch at that time, and every throttling decision does epoch += 1. A 429 only counts when
 * the request is under the **current** cap (epoch only evaluates the current value when equal); a 429 from a previous epoch is one that has already been
 * cut off from the cap — it only clears the streak and refreshes the cooldown. Success is the same: only a success in the current epoch counts toward the streak.
 *
 * The signal method returns the list of cap changes caused by this signal (usually 0 or 1; immediately after a rate-limit reset it may be 2 entries),
 * and the caller emits the `concurrency-changed` event.
 */

import type { ConcurrencyChange, ConcurrencyChangeReason } from "./types.js";

/**
 * The cap limit `cap = max(FLOOR, floor(cap × 0.75))` (the factor changed from 0.5 to 0.75):
 * reduces the cap by half to "only one or two over the border" — on a 429 the cap is high, so it rarely indicates a doubling.
 */
export const CONCURRENCY_DECREASE_FACTOR = 0.75;
/** Extension duration. */
export const CONCURRENCY_INCREASE_STEP = 1;
/**
 * Every +1 in concurrency requires K successful requests. That value drops from 40 to 4:
 * a probe failure costs only one request (hit a 429 once and then return to `lastGood`, a known-good level); it is not worth
 * using 40 successful requests to change a probe.
 */
export const CONCURRENCY_INCREASE_AFTER_SUCCESSES = 4;
/** At least one probe is always running. */
export const CONCURRENCY_FLOOR = 1;
/** If a key has forgotten what it learned after so long (and is not in flight), cap returns to the ceiling. */
export const CONCURRENCY_IDLE_RESET_MS = 300_000;

/** Causes of cap reduction. */
export type ConcurrencyThrottleReason = Extract<
  ConcurrencyChangeReason,
  "rate_limited" | "provider_overloaded"
>;

/** Read-only snapshot of the controller (for test assertions and control projection) of the run head `concurrency`). */
export interface ConcurrencyControllerSnapshot {
  readonly key: string;
  readonly ceiling: number;
  readonly cap: number;
  /** Limits the flow-check count; incremented when a request acquires access and reverted when the request ends. */
  readonly epoch: number;
  readonly inFlight: number;
  readonly waiters: number;
  readonly successStreak: number;
  readonly cooldownUntil?: number;
  readonly lastRequestAt?: number;
  readonly lastGood?: number;
  readonly lastBad?: number;
}

export class ConcurrencyController {
  private cap: number;
  private epoch = 0;
  private inFlight = 0;
  private waiters_ = 0;
  private successStreak = 0;
  private cooldownUntil?: number;
  private lastRequestAt?: number;
  private lastGood?: number;
  private lastBad?: number;

  /**
   * @param key provider key (`${providerId}/${modelId}`), only used to fill the change event—the controller itself
   *   is placed in the constructor parameters rather than passed in with every signal: a controller serves only one key, so this is identity, not a parameter.
   * @param ceiling CPU ceiling: both the initial value and the upper bound.
   */
  constructor(
    readonly key: string,
    readonly ceiling: number,
  ) {
    this.cap = ceiling;
  }

  snapshot(): ConcurrencyControllerSnapshot {
    return {
      key: this.key,
      ceiling: this.ceiling,
      cap: this.cap,
      epoch: this.epoch,
      inFlight: this.inFlight,
      waiters: this.waiters_,
      successStreak: this.successStreak,
      ...(this.cooldownUntil === undefined ? {} : { cooldownUntil: this.cooldownUntil }),
      ...(this.lastRequestAt === undefined ? {} : { lastRequestAt: this.lastRequestAt }),
      ...(this.lastGood === undefined ? {} : { lastGood: this.lastGood }),
      ...(this.lastBad === undefined ? {} : { lastBad: this.lastBad }),
    };
  }

  /**
   * Gate (admission conditions): in-flight requests are fewer than cap and no Retry-After cooldown is active—clean, no free re-entry—
   * callers (administrators) on the access path via {@link observe} (access is also a "signal"); the first run after a free hour
   * starts from the ceiling immediately.
   */
  canAdmit(now: number): boolean {
    return (
      this.inFlight < this.cap && (this.cooldownUntil === undefined || now >= this.cooldownUntil)
    );
  }

  /** The "free" check, performed only before access (before the observer releases). */
  observe(now: number): ConcurrencyChange[] {
    return this.idleReset(now);
  }

  /**
   * Admits a request: `inFlight++`, refreshes `lastRequestAt`, and returns the epoch it belongs to (the request is returned at the end).
   * Does not restore "free"—the caller has already run {@link observe}; running it again would just have observe
   * judge "not free", so access cannot be free.
   */
  admitted(now: number): number {
    this.lastRequestAt = now;
    this.inFlight += 1;
    return this.epoch;
  }

  /**
   * A request finished successfully: `inFlight--`; only **current epoch** successes make
   * `successStreak++`—successes from a previous epoch were proved under the old cap, whose low load does not mean the new cap can be higher.
   * `successStreak ≥ K` **proves** the current cap usable: `lastGood = max(lastGood, cap)` (only a
   * completed streak can establish lastGood; a reduced cap cannot). Meets waiters **and** `cap < ceiling` → +1.
   * Without waiters, the streak accumulates but nothing is fulfilled.
   */
  succeeded(now: number, epoch: number): ConcurrencyChange[] {
    const changes = this.idleReset(now);
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (epoch !== this.epoch) return changes;
    this.successStreak += 1;
    if (this.successStreak < CONCURRENCY_INCREASE_AFTER_SUCCESSES) return changes;
    // This level is a whole streak of proven availability—no one is waiting to climb up at this moment.
    if (this.lastGood === undefined || this.cap > this.lastGood) this.lastGood = this.cap;
    if (this.waiters_ <= 0 || this.cap >= this.ceiling) return changes;
    const previous = this.cap;
    this.cap = Math.min(this.ceiling, previous + CONCURRENCY_INCREASE_STEP);
    this.successStreak = 0;
    changes.push(this.change(previous, "recovered"));
    return changes;
  }

  /**
   * Rate-limited/overloaded. All `inFlight--`, streak cleared, Retry-After applied and cooldown
   * pushed to later.
   *
   * Only a 429 with `epoch === current epoch` moves cap: that request was assessed under the current cap;
   * a 429 from a previous epoch is ignored (a non-event). At the current epoch there are two cases: if detection is **above** `lastGood` → return
   * `lastGood` (and note `lastBad`, not to be reduced); otherwise (`lastGood` absent or `cap ≤ lastGood`): the wall moved →
   * `cap = max(FLOOR, floor(cap × 0.75))`, and note `lastBad = previous cap`, and **clear** `lastGood`—it has just been
   * faked, and the new cap has not received any streak proof (a reduced cap does not establish lastGood). After both, `epoch += 1`—
   * even if cap is already at the floor and the numbers do not change, this doubles the page: the same set of requests can only trigger a single judgment.
   */
  throttled(
    now: number,
    epoch: number,
    reason: ConcurrencyThrottleReason,
    retryAfterMs?: number,
  ): ConcurrencyChange[] {
    const changes = this.idleReset(now);
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.successStreak = 0;
    const cooldownMs = retryAfterMs !== undefined && retryAfterMs > 0 ? retryAfterMs : undefined;
    if (cooldownMs !== undefined) {
      this.cooldownUntil = Math.max(this.cooldownUntil ?? 0, now + cooldownMs);
    }
    if (epoch !== this.epoch) return changes;

    const previous = this.cap;
    if (this.lastGood !== undefined && this.cap > this.lastGood) {
      this.lastBad = this.cap;
      this.cap = this.lastGood;
    } else {
      this.cap = Math.max(CONCURRENCY_FLOOR, Math.floor(this.cap * CONCURRENCY_DECREASE_FACTOR));
      this.lastBad = previous;
      this.lastGood = undefined;
    }
    this.epoch += 1;
    // cap No on the floor Retry-After Nothing has changed, nothing has happened, nothing has changed Retry-After The limits even though cap Don’t move
    // I need to give run The head knows “cold up to…", So bring cooldownMs all of them.
    if (previous === this.cap && cooldownMs === undefined) return changes;
    changes.push(this.change(previous, reason, cooldownMs));
    return changes;
  }

  /** Unlimited but unlimited failure ( timeout / 5xx / The network :`inFlight--`, Cleaned streak, cap not moving. */
  failedTransient(now: number): ConcurrencyChange[] {
    const changes = this.idleReset(now);
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.successStreak = 0;
    return changes;
  }

  /** A request for permanent failure / cancellation of the end, or ticket Only see release No end of the event: only do `inFlight--`. */
  ended(now: number): ConcurrencyChange[] {
    const changes = this.idleReset(now);
    this.inFlight = Math.max(0, this.inFlight - 1);
    return changes;
  }

  /** The number of waiters that the controller feed when the line changes (there is a need to add) cap). */
  waiters(now: number, count: number): ConcurrencyChange[] {
    const changes = this.idleReset(now);
    this.waiters_ = Math.max(0, count);
    return changes;
  }

  // ——————————————————————————————— Internal ———————————————————————————————

  /**
   * Recovery of the free:`now − lastRequestAt ≥ IDLE_RESET_MS` Not flying → cap Back to the roof
   * Cleaned streak / cooldown / lastGood / lastBad, epoch += 1. Inertia occurs when any signal arrives (unlimited timer).
   */
  private idleReset(now: number): ConcurrencyChange[] {
    if (
      this.lastRequestAt === undefined ||
      this.inFlight !== 0 ||
      now - this.lastRequestAt < CONCURRENCY_IDLE_RESET_MS
    ) {
      return [];
    }
    const previous = this.cap;
    // No thing to do when the roof is already and is clean (or every free signal is double a page) epoch).
    if (
      previous === this.ceiling &&
      this.successStreak === 0 &&
      this.cooldownUntil === undefined &&
      this.lastGood === undefined &&
      this.lastBad === undefined
    ) {
      return [];
    }
    this.cap = this.ceiling;
    this.successStreak = 0;
    this.cooldownUntil = undefined;
    this.lastGood = undefined;
    this.lastBad = undefined;
    this.epoch += 1;
    // lastRequestAt Note: The next time the signal remains empty should not be “reinstalled” again; at this time the status is already on the roof.
    return previous === this.cap ? [] : [this.change(previous, "idle_reset")];
  }

  private change(
    previous: number,
    reason: ConcurrencyChangeReason,
    cooldownMs?: number,
  ): ConcurrencyChange {
    return {
      key: this.key,
      previous,
      next: this.cap,
      reason,
      ...(this.lastGood === undefined ? {} : { lastGood: this.lastGood }),
      ...(this.lastBad === undefined ? {} : { lastBad: this.lastBad }),
      ...(cooldownMs === undefined ? {} : { cooldownMs }),
    };
  }
}
