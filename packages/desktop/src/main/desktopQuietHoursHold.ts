// Quiet hours for task notifications (specs/time-and-focus.md). Main holds finished and failed
// task notifications during a quiet period and delivers them when it ends; approvals and questions
// are not shown as banners (the window's notification center still badges them). No Electron
// import: the clock, timers and delivery are injected so the rule is testable.
import {
  DEFAULT_TIME_AND_FOCUS,
  normalizeTimeAndFocus,
  quietHoursDecision,
  type TimeAndFocusPreferences,
} from "@orvlet/shared/time-and-focus";

export const MAX_HELD_QUIET_HOURS_NOTIFICATIONS = 100;

export interface QuietHoursHoldDeps<T> {
  now(): Date;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  /** Delivers a held item; false when its window is gone (the item is dropped). */
  deliver(item: T): boolean;
}

export function createQuietHoursHold<T>(deps: QuietHoursHoldDeps<T>) {
  let preferences: TimeAndFocusPreferences = DEFAULT_TIME_AND_FOCUS;
  const held: T[] = [];
  let timer: unknown = null;
  let timerDue: number | null = null;

  const clear = () => {
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
    timerDue = null;
  };
  const release = () => {
    clear();
    const items = held.splice(0, held.length);
    let delivered = 0;
    for (const item of items) if (deps.deliver(item)) delivered += 1;
    return delivered;
  };
  const schedule = (until: Date) => {
    const due = until.getTime();
    if (timerDue === due) return;
    clear();
    timerDue = due;
    // Timers are bounded; a far end re-checks at most every hour.
    const delay = Math.min(Math.max(due - deps.now().getTime(), 0), 60 * 60_000);
    timer = deps.setTimer(() => {
      timer = null;
      timerDue = null;
      const decision = quietHoursDecision(preferences, "completed", deps.now());
      if (decision.kind === "hold") schedule(decision.until);
      else release();
    }, delay);
  };

  return {
    setPreferences(value: unknown) {
      preferences = value === undefined ? DEFAULT_TIME_AND_FOCUS : normalizeTimeAndFocus(value);
      const decision = quietHoursDecision(preferences, "completed", deps.now());
      if (decision.kind === "hold") {
        if (held.length > 0) schedule(decision.until);
      } else if (held.length > 0) {
        release();
      }
    },
    preferences: () => preferences,
    /**
     * "deliver" to show now, "held" when kept until quiet hours end, "badge-only" when no banner
     * or sound may be shown (approvals and questions).
     */
    admit(status: string, item: T): "deliver" | "held" | "badge-only" {
      const decision = quietHoursDecision(preferences, status, deps.now());
      if (decision.kind === "deliver") return "deliver";
      if (decision.kind === "badge-only") return "badge-only";
      if (held.length >= MAX_HELD_QUIET_HOURS_NOTIFICATIONS) held.shift();
      held.push(item);
      schedule(decision.until);
      return "held";
    },
    heldCount: () => held.length,
    /** Quit: drops held items (the window's notification center already lists them). */
    dispose() {
      clear();
      held.length = 0;
    },
  };
}
