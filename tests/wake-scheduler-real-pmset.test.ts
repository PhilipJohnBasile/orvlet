// Run with: pnpm exec tsx --test tests/wake-scheduler-real-pmset.test.ts
// specs/scheduled-tasks.md, "Waking the Mac": the commands Orvlet builds, run against the REAL
// /usr/bin/pmset and /usr/bin/osascript of this Mac, without administrator rights. Nothing here can
// change the power schedule: the AppleScript is run with its `with administrator privileges` clause
// removed (no dialog, no password), pmset refuses every change as a normal user, and the test refuses
// to run as root. It proves what the fake-runner tests cannot: real pmset accepts every date Orvlet
// writes (pmset checks the date before it checks for root: a bad date exits 70, a good one exits 1
// with "must be run as root"), the AppleScript quoting survives the real osascript compiler and shell,
// the ok:/fail: tags come back per command, a real cancel (-128) is classified as cancelled, and
// `pmset -g sched` is readable and parsed. The elevated run and a real sleep and wake remain the
// owner's check (docs/parity-workstreams/receipts/missing-easiest-first-20261009/row29/README.md).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import {
  MAX_WAKES,
  buildPmsetScript,
  createWakeScheduler,
  formatPmsetDate,
  isAmbiguousLocalTime,
  parsePmsetResults,
  parsePmsetSchedule,
  plannedWakes,
  readPmsetSchedule,
  runPrivilegedWithOsascript,
  wakeTimeForRun,
} from "../packages/desktop/src/main/desktopWakeScheduler.ts";

const HOUR = 3_600_000;
const ELEVATION = " with administrator privileges";
const skip =
  process.platform !== "darwin"
    ? "pmset and osascript exist only on macOS"
    : process.getuid?.() === 0
      ? "refusing to run as root: pmset would really change the power schedule"
      : false;

function run(file: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 30_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** The exact script Orvlet runs, minus the elevation clause only (the prompt clause is kept). */
function unelevated(script: string): string {
  assert.equal(script.split(ELEVATION).length, 2, "the script asks for administrator privileges exactly once");
  const result = script.replace(ELEVATION, "");
  assert.doesNotMatch(result, /administrator/u);
  return result;
}

/** Upcoming runs like the scheduler reports: hourly and daily ones, a month end and a year end. */
function sampleRuns(now: number): number[] {
  const runs = Array.from({ length: 30 }, (_, index) => now + (index + 1) * HOUR + 7 * 60_000);
  return runs;
}

test("real pmset accepts every wake date Orvlet writes and refuses only for lack of root", { skip }, async () => {
  const now = Date.now();
  const wakes = [
    ...plannedWakes(sampleRuns(now), now),
    wakeTimeForRun(new Date(2026, 11, 31, 23, 59, 30).getTime()),
    wakeTimeForRun(new Date(2027, 0, 1, 0, 0, 0).getTime()),
    wakeTimeForRun(new Date(2028, 1, 29, 9, 0, 0).getTime()),
  ];
  assert.ok(wakes.length >= MAX_WAKES);
  for (const wake of wakes) {
    const date = formatPmsetDate(wake);
    for (const args of [["schedule", "wake", date], ["schedule", "cancel", "wake", date]]) {
      const result = await run("/usr/bin/pmset", args);
      assert.equal(result.code, 1, `pmset ${args.join(" ")}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr + result.stdout, /must be run as root/u);
      assert.doesNotMatch(result.stderr + result.stdout, /Badly formatted date/u);
    }
  }
  // Control: a date pmset cannot parse fails earlier, with 70, so exit 1 above means "parsed".
  // (pmset is lenient about separators and trailing text, so the controls are dates it rejects:
  // ISO order, day before month, an impossible hour, no time.)
  for (const bad of ["2026-10-20 03:59", "20/10/26 03:59:00", "13/40/26 03:59:00", "10/20/26 25:00:00", "10/20/26"]) {
    const result = await run("/usr/bin/pmset", ["schedule", "wake", bad]);
    assert.equal(result.code, 70, `bad date ${bad}: ${result.stderr}`);
    assert.match(result.stderr + result.stdout, /Badly formatted date/u);
  }
});

test("the AppleScript Orvlet builds runs through real osascript and returns one tag per command", { skip }, async () => {
  const now = Date.now();
  const wakes = plannedWakes(sampleRuns(now), now);
  const cancel = [wakeTimeForRun(now + 50 * HOUR), wakeTimeForRun(now + 51 * HOUR)];
  // The prompt carries quotes and a backslash so the escaping is checked by the real compiler.
  const prompt = 'Orvlet wants "to" wake this Mac \\ for scheduled tasks.';
  const script = buildPmsetScript({ wakes, cancel, prompt });
  const real = await runPrivilegedWithOsascript(unelevated(script));
  assert.equal(real.status, "ok", JSON.stringify(real));
  const output = real.status === "ok" ? real.output : "";
  const tags = output.split(/\r?\n|\r/u).filter(Boolean);
  assert.deepEqual(
    tags,
    [...cancel.map((_w, index) => `fail:c${index}`), ...wakes.map((_w, index) => `fail:w${index}`)],
    "as a normal user every real pmset command fails and says so",
  );
  const parsed = parsePmsetResults(output);
  assert.equal(parsed.cancelled.size + parsed.scheduled.size, 0);

  // The success branch of the same quoting: the same script with pmset swapped for /usr/bin/true.
  const succeeding = unelevated(script).replaceAll("/usr/bin/pmset ", "/usr/bin/true ");
  const ok = await runPrivilegedWithOsascript(succeeding);
  assert.equal(ok.status, "ok");
  const done = parsePmsetResults(ok.status === "ok" ? ok.output : "");
  assert.deepEqual([...done.cancelled], cancel.map((_w, index) => index));
  assert.deepEqual([...done.scheduled], wakes.map((_w, index) => index));
});

test("real osascript errors are classified: user cancel (-128) is cancelled, others failed", { skip }, async () => {
  assert.deepEqual(await runPrivilegedWithOsascript("error number -128"), { status: "cancelled" });
  assert.deepEqual(await runPrivilegedWithOsascript('error "pmset could not run" number 1'), { status: "failed" });
  assert.deepEqual(await runPrivilegedWithOsascript("this is not AppleScript ("), { status: "failed" });
});

test("pmset -g sched is read without administrator rights and parsed", { skip }, async () => {
  const output = await readPmsetSchedule();
  assert.equal(typeof output, "string", "pmset -g sched is readable by a normal user");
  const listed = parsePmsetSchedule(output ?? "");
  // Every listed wake parses to a real time; lines of other kinds are ignored.
  for (const wake of listed) assert.ok(Number.isFinite(wake));
  const lines = (output ?? "").split("\n").filter((line) => /^\s*\[\d+\]\s+wake at /u.test(line));
  assert.equal(listed.size <= lines.length, true);
});

test("the controller with the real binaries (unelevated) records every failure and sets nothing", { skip }, async () => {
  const before = await readPmsetSchedule();
  const saved: number[][] = [];
  const scripts: string[] = [];
  const scheduler = createWakeScheduler({
    runPrivileged: (script) => {
      scripts.push(script);
      return runPrivilegedWithOsascript(unelevated(script));
    },
    readSchedule: readPmsetSchedule,
    persist: (wakes) => {
      saved.push(wakes);
    },
  });
  const now = Date.now();
  // The scheduler skips a wake whose local time happens twice (the DST fall-back hour), so the second run
  // is the first hour at or after 26 h ahead that is not inside such an interval.
  let secondRun = now + 26 * HOUR;
  while (isAmbiguousLocalTime(wakeTimeForRun(secondRun))) secondRun += HOUR;
  scheduler.setUpcomingRuns([now + 2 * HOUR, secondRun]);
  const state = await scheduler.scheduleWakes();
  assert.equal(scripts.length, 1);
  assert.match(scripts[0]!, /with administrator privileges with prompt "Orvlet wants to wake this Mac 2 times/u);
  assert.deepEqual(state.scheduledWakes, []);
  assert.match(state.problem ?? "", /^2 of 2 wake changes failed/u);
  assert.deepEqual(saved, [[]]);
  // A saved wake the real schedule does not list is dropped by the read, without any dialog.
  const stale = wakeTimeForRun(now + 30 * HOUR + 17 * 60_000);
  assert.equal(parsePmsetSchedule(before ?? "").has(stale), false);
  scheduler.restore([stale]);
  const removed = await scheduler.removeWakes();
  assert.equal(scripts.length, 1, "no osascript run: the real power schedule does not list the saved wake");
  assert.match(removed.problem ?? "", /nothing to change/u);
  assert.deepEqual(removed.scheduledWakes, []);
  assert.equal(await readPmsetSchedule(), before, "the real power schedule is unchanged");
});
