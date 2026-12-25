// Run with: pnpm exec tsx --test tests/time-and-focus.row1658.test.ts
// Row 1658 (specs/time-and-focus.md) under a simulated clock: quiet periods, the hold/badge
// decision, delivery at the end of quiet hours, and break reminders.
import assert from "node:assert/strict";
import test from "node:test";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
} from "../packages/shared/src/index.ts";
import {
  createBreakReminderTracker,
  currentQuietPeriod,
  DEFAULT_TIME_AND_FOCUS,
  normalizeTimeAndFocus,
  quietHoursDecision,
  type TimeAndFocusPreferences,
} from "../packages/shared/src/time-and-focus.ts";
import {
  createQuietHoursHold,
  MAX_HELD_QUIET_HOURS_NOTIFICATIONS,
} from "../packages/desktop/src/main/desktopQuietHoursHold.ts";

const quiet = (patch: Partial<TimeAndFocusPreferences["quietHours"]> = {}): TimeAndFocusPreferences => ({
  ...DEFAULT_TIME_AND_FOCUS,
  quietHours: { ...DEFAULT_TIME_AND_FOCUS.quietHours, enabled: true, ...patch },
});
// 2026-10-20 is a Tuesday (day 2).
const at = (day: number, hours: number, minutes = 0) => new Date(2026, 9, day, hours, minutes);

test("stored preferences normalize field by field; patches are strict; both are off by default", () => {
  const stored = appSettingsSchema.parse({
    timeAndFocus: { breakReminders: { enabled: true, activeMinutes: 5 }, quietHours: { start: "25:00", days: [1, 1, 3] } },
    composerPlainText: true,
  });
  assert.equal(stored.timeAndFocus?.breakReminders.enabled, true);
  assert.equal(stored.timeAndFocus?.breakReminders.activeMinutes, 60);
  assert.equal(stored.timeAndFocus?.quietHours.start, "22:00");
  assert.deepEqual(stored.timeAndFocus?.quietHours.days, [1, 3]);
  assert.equal(stored.composerPlainText, true);
  assert.equal(normalizeTimeAndFocus(undefined).quietHours.enabled, false);
  assert.equal(normalizeTimeAndFocus(undefined).breakReminders.enabled, false);
  assert.equal(appSettingsPatchSchema.safeParse({ timeAndFocus: { version: 1 } }).success, false);
  assert.equal(appSettingsPatchSchema.safeParse({ timeAndFocus: quiet() }).success, true);
});

test("an overnight period spans midnight and honours the day it starts", () => {
  const prefs = quiet({ start: "22:00", end: "07:00", days: [2] });
  assert.ok(currentQuietPeriod(prefs, at(20, 23)));
  assert.ok(currentQuietPeriod(prefs, at(21, 6, 59)), "Wednesday morning belongs to Tuesday's period");
  assert.equal(currentQuietPeriod(prefs, at(21, 7)), null);
  assert.equal(currentQuietPeriod(prefs, at(21, 23)), null, "Wednesday is not a listed start day");
  assert.equal(currentQuietPeriod(prefs, at(20, 21, 59)), null);
  const same = quiet({ start: "12:00", end: "13:00" });
  assert.ok(currentQuietPeriod(same, at(20, 12, 30)));
  assert.equal(currentQuietPeriod(quiet({ start: "09:00", end: "09:00" }), at(20, 9)), null);
  assert.equal(currentQuietPeriod({ ...prefs, quietHours: { ...prefs.quietHours, enabled: false } }, at(20, 23)), null);
});

test("finished tasks are held until the end; approvals and questions are badge-only", () => {
  const prefs = quiet();
  const decision = quietHoursDecision(prefs, "completed", at(20, 23));
  assert.equal(decision.kind, "hold");
  assert.equal(decision.kind === "hold" && decision.until.getTime(), at(21, 7).getTime());
  assert.equal(quietHoursDecision(prefs, "permission_request", at(20, 23)).kind, "badge-only");
  assert.equal(quietHoursDecision(prefs, "elicitation_request", at(20, 23)).kind, "badge-only");
  assert.equal(quietHoursDecision(prefs, "completed", at(20, 12)).kind, "deliver");
});

function simulatedHold() {
  let now = at(20, 23);
  const timers: { fire: () => void; at: number; cleared: boolean }[] = [];
  const delivered: string[] = [];
  const hold = createQuietHoursHold<string>({
    now: () => now,
    setTimer: (callback, delayMs) => {
      const timer = { fire: callback, at: now.getTime() + delayMs, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
    deliver: (item) => {
      delivered.push(item);
      return true;
    },
  });
  /** Moves the clock and fires due timers in order. */
  const advanceTo = (next: Date) => {
    now = next;
    for (;;) {
      const due = timers.find((timer) => !timer.cleared && timer.at <= now.getTime());
      if (!due) return;
      due.cleared = true;
      due.fire();
    }
  };
  return { hold, delivered, advanceTo, timers };
}

test("a task finishing during quiet hours shows nothing until quiet hours end, then is delivered", () => {
  const sim = simulatedHold();
  sim.hold.setPreferences(quiet());
  assert.equal(sim.hold.admit("completed", "task-a finished"), "held");
  assert.equal(sim.hold.admit("permission_request", "task-b approval"), "badge-only");
  assert.equal(sim.hold.admit("failed", "task-c failed"), "held");
  sim.advanceTo(at(21, 3));
  assert.deepEqual(sim.delivered, [], "hourly re-checks deliver nothing before the end");
  sim.advanceTo(at(21, 7));
  assert.deepEqual(sim.delivered, ["task-a finished", "task-c failed"]);
  assert.equal(sim.hold.heldCount(), 0);
  assert.equal(sim.hold.admit("completed", "task-d"), "deliver");
});

test("turning quiet hours off delivers held notifications at once; the hold is capped", () => {
  const sim = simulatedHold();
  sim.hold.setPreferences(quiet());
  for (let index = 0; index < MAX_HELD_QUIET_HOURS_NOTIFICATIONS + 3; index += 1) sim.hold.admit("completed", `n${index}`);
  assert.equal(sim.hold.heldCount(), MAX_HELD_QUIET_HOURS_NOTIFICATIONS);
  sim.hold.setPreferences(DEFAULT_TIME_AND_FOCUS);
  assert.equal(sim.delivered.length, MAX_HELD_QUIET_HOURS_NOTIFICATIONS);
  assert.equal(sim.delivered[0], "n3");
});

test("a break reminder appears after the configured active time, resets after idleness and waits in quiet hours", () => {
  const prefs: TimeAndFocusPreferences = {
    ...DEFAULT_TIME_AND_FOCUS,
    breakReminders: { enabled: true, activeMinutes: 30, idleResetMinutes: 5 },
  };
  const tracker = createBreakReminderTracker();
  const minute = (m: number) => new Date(at(20, 9).getTime() + m * 60_000);
  const observe = (m: number, idle = 0, appActive = true, preferences = prefs) =>
    tracker.observe({ now: minute(m), preferences, systemIdleSeconds: idle, appActive });
  for (let m = 0; m < 30; m += 1) assert.equal(observe(m), null, `minute ${m}`);
  assert.equal(observe(30), "remind");
  assert.equal(observe(31), null);
  // Six idle minutes end the stretch; activity starts a fresh one.
  assert.equal(observe(40, 6 * 60), null);
  assert.equal(observe(41), null);
  assert.equal(observe(70), null);
  assert.equal(observe(71), "remind");
  // Background time pauses but does not reset; quiet hours hold the reminder.
  const quietPrefs = { ...prefs, quietHours: { ...prefs.quietHours, enabled: true, start: "00:00", end: "23:59" } };
  assert.equal(observe(102, 0, false), null);
  assert.equal(observe(102, 0, true, quietPrefs), null);
  assert.equal(observe(103, 0, true, { ...prefs, breakReminders: { ...prefs.breakReminders, enabled: false } }), null);
  assert.equal(tracker.activeMs(minute(103)), 0);
});
