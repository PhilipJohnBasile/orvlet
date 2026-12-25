import assert from "node:assert/strict";
import test from "node:test";
import {
  isTaskResting, nextLimitResetAt, sanitizeTaskRest, selectAutoSettleKeys, snoozePresetTime,
  useTaskRestStore, DEFAULT_TASK_REST_SETTINGS,
} from "../src/sidebar-tasks/taskRest.ts";

const K = "/w::t1";
test("settle, snooze, wake, undo restore and expiry", () => {
  const s = useTaskRestStore.getState();
  const prev = s.settle(K, 1000);
  assert.equal(prev, undefined);
  assert.ok(isTaskResting(useTaskRestStore.getState().entries[K], 5000));
  useTaskRestStore.getState().setEntry(K, prev); // Undo
  assert.equal(useTaskRestStore.getState().entries[K], undefined);
  useTaskRestStore.getState().snooze(K, 10_000, "time");
  assert.ok(isTaskResting(useTaskRestStore.getState().entries[K], 9_999));
  assert.deepEqual(useTaskRestStore.getState().expire(10_000), [K]);
  assert.equal(useTaskRestStore.getState().entries[K], undefined);
  useTaskRestStore.getState().snooze(K, 99_000, "time");
  useTaskRestStore.getState().wake(K);
  assert.equal(isTaskResting(useTaskRestStore.getState().entries[K], 1), false);
});
test("sanitize drops junk; presets are in the future; limit reset prefers a blocked window", () => {
  assert.deepEqual(sanitizeTaskRest({ entries: { bad: { settledAt: 1 }, "a::b": { snoozedUntil: -1 } } }).entries, {});
  const now = Date.parse("2026-11-05T10:00:00");
  for (const p of ["one-hour", "this-evening", "tomorrow-morning", "next-week"] as const) assert.ok(snoozePresetTime(p, now) > now);
  const t = (h: number) => new Date(now + h * 3_600_000).toISOString();
  assert.equal(nextLimitResetAt([{ windows: [{ resetAt: t(1), remaining: 5 }, { resetAt: t(3), remaining: 0 }] }], now), Date.parse(t(3)));
  assert.equal(nextLimitResetAt([{ windows: [] }], now), undefined);
});
test("auto-settle: idle days, never busy, opted-out or resting tasks", () => {
  const now = 10 * 86_400_000;
  const data = { entries: { "w::c": { autoSettleDisabled: true } }, settings: { ...DEFAULT_TASK_REST_SETTINGS, autoSettleEnabled: true } };
  const c = (key: string, days: number, busy = false) => ({ key, updatedAt: now - days * 86_400_000, busy, pinned: false });
  assert.deepEqual(selectAutoSettleKeys([c("w::a", 4), c("w::b", 1), c("w::c", 9), c("w::d", 9, true)], data, now), ["w::a"]);
  assert.deepEqual(selectAutoSettleKeys([c("w::a", 9)], { ...data, settings: DEFAULT_TASK_REST_SETTINGS }, now), []);
});
test("auto-settle: ended PR settles at once; open PR and watched PR hold; user-message clock", () => {
  const now = 10 * 86_400_000;
  const base = { ...DEFAULT_TASK_REST_SETTINGS, autoSettleEnabled: true };
  const data = { entries: {}, settings: base };
  const c = (key: string, days: number, extra = {}) => ({ key, updatedAt: now - days * 86_400_000, busy: false, pinned: false, ...extra });
  assert.deepEqual(selectAutoSettleKeys([c("w::a", 0, { pullRequest: "ended" })], data, now), ["w::a"]);
  assert.deepEqual(selectAutoSettleKeys([c("w::a", 0, { pullRequest: "ended", watchPending: true })], data, now), []);
  assert.deepEqual(selectAutoSettleKeys([c("w::a", 9, { pullRequest: "open" })], data, now), ["w::a"]);
  assert.deepEqual(selectAutoSettleKeys([c("w::a", 9, { pullRequest: "open" })], { ...data, settings: { ...base, autoSettleKeepOpenPr: true } }, now), []);
  assert.deepEqual(selectAutoSettleKeys([c("w::a", 9, { watchPending: true })], data, now), []);
  assert.deepEqual(selectAutoSettleKeys([c("w::a", 9, { pinned: true, pullRequest: "ended" })], data, now), []);
  assert.deepEqual(selectAutoSettleKeys([c("w::a", 0, { lastUserMessageAt: now - 5 * 86_400_000 })], data, now), ["w::a"]);
});

test("row 3180: the idle clock follows the user's own message time, not later agent activity", () => {
  const data = sanitizeTaskRest({ settings: { autoSettleEnabled: true, autoSettleIdleDays: 3 } });
  const now = 10 * 86_400_000;
  const old = now - 5 * 86_400_000;
  const fresh = now - 3_600_000;
  // The agent updated the task an hour ago, but the user last wrote five days ago: it settles.
  assert.deepEqual(selectAutoSettleKeys([{ key: "w::a", updatedAt: fresh, busy: false, pinned: false, lastUserMessageAt: old }], data, now), ["w::a"]);
  // Control: the user wrote an hour ago, the agent's last update was old: it stays.
  assert.deepEqual(selectAutoSettleKeys([{ key: "w::b", updatedAt: old, busy: false, pinned: false, lastUserMessageAt: fresh }], data, now), []);
  // Without a recorded user message the task's own update time is used.
  assert.deepEqual(selectAutoSettleKeys([{ key: "w::c", updatedAt: old, busy: false, pinned: false }], data, now), ["w::c"]);
  // A pinned task is never settled.
  assert.deepEqual(selectAutoSettleKeys([{ key: "w::d", updatedAt: old, busy: false, pinned: true, lastUserMessageAt: old }], data, now), []);
});
