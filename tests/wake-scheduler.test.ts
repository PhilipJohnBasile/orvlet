// Run with: pnpm exec tsx --test tests/wake-scheduler.test.ts
// specs/scheduled-tasks.md, "Waking the Mac": the upcoming runs the scheduler reports, the pmset
// command run with the administrator dialog, and that only the user's clicks run it. The privileged
// runner is a fake; nothing here runs osascript or pmset.
import assert from "node:assert/strict";
import test from "node:test";
import { createUpcomingRunsReporter, upcomingRuns } from "../packages/desktop/src/scheduler/nextRun.ts";
import {
  MAX_WAKES,
  buildPmsetScript,
  createWakeScheduler,
  WAKE_MIN_AHEAD_MS,
  formatPmsetDate,
  isAmbiguousLocalTime,
  parsePmsetResults,
  parsePmsetSchedule,
  plannedWakes,
  wakeTimeForRun,
  type PrivilegedResult,
} from "../packages/desktop/src/main/desktopWakeScheduler.ts";
import { describeWakeSchedulerState } from "../packages/shared/src/wake-scheduler.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";

const NOW = new Date(2026, 8, 29, 20, 0, 0).getTime();
const HOUR = 3_600_000;

test("upcoming runs follow recurring schedules within 48 hours and skip disabled and past runs", () => {
  const every6h = (_a: unknown, after: number) => after + 6 * HOUR;
  const runs = upcomingRuns(
    [
      { enabled: true, nextRunAt: NOW + HOUR, recurring: true },
      { enabled: false, nextRunAt: NOW + 2 * HOUR, recurring: true },
      { enabled: true, nextRunAt: NOW + 3 * HOUR, recurring: false },
      { enabled: true, nextRunAt: null },
      { enabled: true, nextRunAt: NOW - 1, recurring: false },
    ],
    NOW,
    every6h,
  );
  assert.deepEqual(runs, [1, 3, 7, 13, 19, 25, 31, 37, 43].map((h) => NOW + h * HOUR));
  const stuck = upcomingRuns([{ enabled: true, nextRunAt: NOW + HOUR }], NOW, () => NOW + HOUR);
  assert.deepEqual(stuck, [NOW + HOUR], "a schedule that does not advance stops");
});

test("the reporter posts only when the runs changed", async () => {
  const posted: number[][] = [];
  let list = [{ enabled: true, nextRunAt: NOW + HOUR, recurring: false }];
  const report = createUpcomingRunsReporter({ list: async () => list, computeNext: () => null, post: (runs) => posted.push(runs), now: () => NOW });
  await report();
  await report();
  list = [];
  await report();
  assert.deepEqual(posted, [[NOW + HOUR], []]);
});

test("pmset dates, planned wakes and the script", () => {
  assert.equal(formatPmsetDate(new Date(2026, 9, 1, 7, 5, 0).getTime()), "10/01/26 07:05:00");
  assert.equal(wakeTimeForRun(new Date(2026, 9, 1, 7, 5, 30).getTime()), new Date(2026, 9, 1, 7, 4, 0).getTime());
  assert.ok(WAKE_MIN_AHEAD_MS > 120_000, "a run must be further away than the dialog can take");
  assert.deepEqual(plannedWakes([NOW + 60_000, NOW + 4 * 60_000, NOW + HOUR, NOW + HOUR + 10_000], NOW), [wakeTimeForRun(NOW + HOUR)]);
  assert.equal(plannedWakes(Array.from({ length: 30 }, (_, i) => NOW + (i + 1) * HOUR), NOW).length, MAX_WAKES);
  const script = buildPmsetScript({
    wakes: [new Date(2026, 9, 1, 7, 4, 0).getTime()],
    cancel: [new Date(2026, 9, 1, 6, 0, 0).getTime()],
    prompt: 'Orvlet wants "to" wake',
  });
  assert.equal(
    script,
    `do shell script "/usr/bin/pmset schedule cancel wake '10/01/26 06:00:00' >/dev/null 2>&1 && echo ok:c0 || echo fail:c0; /usr/bin/pmset schedule wake '10/01/26 07:04:00' >/dev/null 2>&1 && echo ok:w0 || echo fail:w0" with administrator privileges with prompt "Orvlet wants \\"to\\" wake"`,
  );
  const results = parsePmsetResults("ok:c0\nfail:w0\nok:w1\n");
  assert.deepEqual([...results.cancelled], [0]);
  assert.deepEqual([...results.scheduled], [1]);
});

test("a wake in the repeated hour when daylight saving time ends is skipped", () => {
  // Construct a timestamp whose wall-clock time repeats (only meaningful where the zone has DST).
  const tz = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const repeated = Date.UTC(2026, 10, 1, 5, 30); // 01:30 EDT, repeated one hour later as 01:30 EST
    assert.equal(isAmbiguousLocalTime(repeated), true);
    assert.equal(isAmbiguousLocalTime(Date.UTC(2026, 10, 1, 12, 0)), false);
    assert.deepEqual(plannedWakes([repeated + 60_000], repeated - 10 * HOUR), []);
    // Lord Howe Island goes back 30 minutes (02:00 LHDT +11 to 01:30 LHST +10:30) on 4 April 2027.
    process.env.TZ = "Australia/Lord_Howe";
    const halfHour = Date.parse("2027-04-03T14:40:00Z"); // 01:40, repeated at 15:10Z
    assert.equal(formatPmsetDate(halfHour), formatPmsetDate(halfHour + 30 * 60_000));
    assert.equal(isAmbiguousLocalTime(halfHour), true);
    assert.equal(isAmbiguousLocalTime(halfHour + 30 * 60_000), true);
    assert.equal(isAmbiguousLocalTime(Date.parse("2027-04-03T14:20:00Z")), false, "01:20 happens once");
    assert.equal(isAmbiguousLocalTime(Date.parse("2027-04-03T15:40:00Z")), false, "02:10 happens once");
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

/** A fake privileged run: every command in the script succeeds unless a result is queued. */
function allOk(script: string): PrivilegedResult {
  const tags = [...script.matchAll(/echo ok:([cw]\d+)/gu)].map((match) => `ok:${match[1]}`);
  return { status: "ok", output: tags.join("\n") };
}

function harness(results: Array<PrivilegedResult | ((script: string) => PrivilegedResult)> = []) {
  const scripts: string[] = [];
  const saved: number[][] = [];
  const scheduler = createWakeScheduler({
    runPrivileged: async (script) => {
      scripts.push(script);
      const next = results.shift();
      return typeof next === "function" ? next(script) : (next ?? allOk(script));
    },
    persist: (wakes) => {
      saved.push(wakes);
    },
    now: () => NOW,
  });
  return { scheduler, scripts, saved };
}

test("restoring saved wakes and new upcoming runs never ask; only the clicks do, once each", async () => {
  const { scheduler, scripts, saved } = harness();
  scheduler.restore([NOW - HOUR, NOW + 30 * 60_000]);
  scheduler.setUpcomingRuns([NOW + 2 * HOUR, NOW + 5 * HOUR]);
  scheduler.setUpcomingRuns([NOW + 3 * HOUR]);
  assert.equal(scripts.length, 0, "no dialog at startup or when runs change");
  assert.deepEqual(scheduler.state().scheduledWakes, [NOW + 30 * 60_000], "past saved wakes are dropped");
  const state = await scheduler.scheduleWakes();
  assert.equal(scripts.length, 1);
  assert.match(scripts[0]!, /cancel wake '09\/29\/26 20:30:00'.*schedule wake '09\/29\/26 22:59:00'/u);
  assert.deepEqual(state.scheduledWakes, [wakeTimeForRun(NOW + 3 * HOUR)]);
  assert.deepEqual(saved, [[wakeTimeForRun(NOW + 3 * HOUR)]]);
  await scheduler.removeWakes();
  assert.equal(scripts.length, 2);
  assert.match(scripts[1]!, /cancel wake '09\/29\/26 22:59:00'/u);
  assert.doesNotMatch(scripts[1]!, /schedule wake '/u);
  assert.deepEqual(saved.at(-1), []);
});

test("a partial success keeps exactly what pmset accepted", async () => {
  const { scheduler, saved } = harness([(script) => ({ status: "ok", output: allOk(script).output.replace("ok:w1", "fail:w1") })]);
  scheduler.setUpcomingRuns([NOW + HOUR, NOW + 2 * HOUR]);
  const state = await scheduler.scheduleWakes();
  assert.deepEqual(state.scheduledWakes, [wakeTimeForRun(NOW + HOUR)]);
  assert.match(state.problem ?? "", /1 of 2 wake changes failed/u);
  assert.deepEqual(saved, [[wakeTimeForRun(NOW + HOUR)]]);
});

test("a cancelled dialog changes nothing; a failed one may have; no runs means no dialog", async () => {
  const { scheduler, scripts, saved } = harness([{ status: "cancelled" }, { status: "failed" }]);
  const empty = await scheduler.scheduleWakes();
  assert.equal(scripts.length, 0);
  assert.match(empty.problem ?? "", /No scheduled run/u);
  scheduler.setUpcomingRuns([NOW + HOUR]);
  assert.match((await scheduler.scheduleWakes()).problem ?? "", /prompt was cancelled; nothing was changed/u);
  assert.deepEqual(saved, [], "a cancel saves nothing");
  assert.match((await scheduler.scheduleWakes()).problem ?? "", /could not change the wake schedule; some changes may have been made/u);
  assert.deepEqual(scheduler.state().scheduledWakes, [], "nothing is shown as set");
  assert.deepEqual(saved, [[wakeTimeForRun(NOW + HOUR)]], "what may have been set is saved, to check later");
});

test("the Settings line and the settings schema", () => {
  const format = (t: number) => new Date(t).toISOString();
  assert.match(describeWakeSchedulerState({ supported: true, upcomingRuns: [], scheduledWakes: [] }, format), /No scheduled run in the next 48 hours\. No wake set/u);
  assert.match(describeWakeSchedulerState({ supported: true, upcomingRuns: [0, 1], scheduledWakes: [0] }, format), /2 scheduled runs.*This Mac wakes 1 time/u);
  assert.equal(appSettingsSchema.parse({ scheduledWakes: ["x"] }).scheduledWakes, undefined);
  assert.equal(appSettingsPatchSchema.safeParse({ scheduledWakes: [NOW] }).success, true);
});

test("pmset -g sched is parsed for wake times only", () => {
  const listed = parsePmsetSchedule(
    "Scheduled power events:\n [0]  wake at 09/29/2026 22:59:00 by 'pmset'\n [1]  poweron at 09/30/2026 06:00:00 by 'pmset'\n [2]  wake at 09/30/26 01:00:05 by 'com.apple.x'\n",
  );
  assert.deepEqual([...listed], [new Date(2026, 8, 29, 22, 59, 0).getTime(), new Date(2026, 8, 30, 1, 0, 5).getTime()]);
});

test("a timed-out request may have changed things; the next click checks the power schedule first", async () => {
  const wake1 = wakeTimeForRun(NOW + HOUR);
  const wake2 = wakeTimeForRun(NOW + 2 * HOUR);
  let schedule: string | null = "";
  const scripts: string[] = [];
  const saved: number[][] = [];
  const results: PrivilegedResult[] = [{ status: "timedOut" }];
  const scheduler = createWakeScheduler({
    runPrivileged: async (script) => {
      scripts.push(script);
      return results.shift() ?? allOk(script);
    },
    readSchedule: async () => schedule,
    persist: (wakes) => {
      saved.push(wakes);
    },
    now: () => NOW,
  });
  scheduler.setUpcomingRuns([NOW + HOUR, NOW + 2 * HOUR]);
  const timedOut = await scheduler.scheduleWakes();
  assert.match(timedOut.problem ?? "", /did not finish in time; some changes may have been made/u);
  assert.deepEqual(timedOut.scheduledWakes, [], "nothing is shown as set");
  assert.deepEqual(saved.at(-1), [wake1, wake2], "what may have been set is saved, to check later");
  // pmset did set the first wake before osascript was stopped. The next click reads the schedule.
  schedule = `Scheduled power events:\n [0]  wake at ${formatPmsetDate(wake1).replace(/\/(\d{2}) /u, "/20$1 ")} by 'pmset'\n [1]  wake at 09/29/2026 23:30:00 by 'someone-else'\n`;
  scheduler.setUpcomingRuns([]);
  await scheduler.removeWakes();
  assert.equal(scripts.length, 2);
  assert.match(scripts[1]!, new RegExp(`cancel wake '${formatPmsetDate(wake1).replace(/\//gu, "\\/")}'`, "u"));
  assert.doesNotMatch(scripts[1]!, /23:30:00|schedule wake '/u, "only Orvlet's own wakes are touched");
  assert.deepEqual(scheduler.state().scheduledWakes, []);
  // A saved wake that the schedule no longer lists is dropped without a dialog; a failed read keeps it.
  scheduler.restore([wake2]);
  schedule = null;
  await scheduler.removeWakes();
  assert.match(scripts[2]!, /cancel wake/u, "a failed read keeps the saved list");
  scheduler.restore([wake2]);
  schedule = "Scheduled power events:\n";
  const checked = await scheduler.removeWakes();
  assert.equal(scripts.length, 3, "a wake pmset no longer lists is dropped without a dialog");
  assert.match(checked.problem ?? "", /nothing to change/u);
  assert.deepEqual(checked.scheduledWakes, []);
});
