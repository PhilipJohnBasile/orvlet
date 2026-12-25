// Run with: node --test tests/pmset-sleep-wake.test.mjs
// The row-791 owner real-sleep check reads `pmset -g log` by its event-type column only and needs a
// Sleep followed by a full Wake that pair with Main's powerMonitor suspend and resume.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import {
  findSleepWakePair,
  osSleepEvidence,
  osSleepSnapshot,
  parsePmsetLog,
  parsePmsetStats,
  parseSysctlTimes,
  pmsetWindowLines,
  realSleepVerdict,
  sleepWakeEntries,
} from "./fixtures/pmset-sleep-wake.mjs";

const exec = promisify(execFile);

// Assertion lines copied from this Mac's `pmset -g log` on 2026-10-14 (Chrome holding a video wake
// lock). The Sleep, Wake, DarkWake, Wake Requests and WakeDetails lines follow the same column layout
// but are written for this test: no real sleep was taken on the shared Mac.
const CHROME_WAKE_LOCK =
  '2026-10-14 00:28:06 -0400 Assertions          \tPID 85184(Google Chrome) Created NoDisplaySleepAssertion "Video Wake Lock" 00:00:00  id:0x0x500009e6e [System: PrevIdle PrevDisp PrevSleep DeclUser IntPrevDisp kCPU kDisp]          ';
const CHROME_WAKE_LOCK_RELEASED =
  '2026-10-14 00:39:34 -0400 Assertions          \tPID 85184(Google Chrome) Released NoDisplaySleepAssertion "Video Wake Lock" 00:11:27  id:0x0x500009e6e [System: PrevIdle PrevDisp PrevSleep DeclUser IntPrevDisp kCPU kDisp]          ';
const SLEEP = "2026-10-14 10:00:05 -0400 Sleep               \tEntering Sleep state due to 'Software Sleep pid=412':TCPKeepAlive=active Using AC (Charge:100%) 25 secs";
const DARK_WAKE = "2026-10-14 10:00:20 -0400 DarkWake            \tDarkWake from Deep Idle [CDN] : due to SMC.OutboxNotEmpty/ Using AC (Charge:100%) 3 secs";
const WAKE_REQUESTS = "2026-10-14 10:00:21 -0400 Wake Requests       \t[*process=mDNSResponder request=Maintenance deltaSecs=7200 wakeAt=2026-10-14 12:00:21]";
const WAKE = "2026-10-14 10:00:30 -0400 Wake                \tDarkWake to FullWake from Deep Idle [CDNVA] : due to HID Activity Using AC (Charge:100%) 40 secs";
const WAKE_DETAILS = "2026-10-14 10:00:30 -0400 WakeDetails         \tDriverReason:HID Activity - DriverDetails:";
const at = (stamp) => Date.parse(stamp);
const SUSPEND = at("2026-10-14T10:00:04-04:00");
const RESUME = at("2026-10-14T10:00:31-04:00");

test("the event type is the column before the tab; timestamps keep their offset", () => {
  const [lock, sleep, wakeRequests, wake] = parsePmsetLog([CHROME_WAKE_LOCK, SLEEP, WAKE_REQUESTS, WAKE].join("\n"));
  assert.equal(lock.type, "Assertions");
  assert.match(lock.details, /Video Wake Lock/u);
  assert.equal(sleep.type, "Sleep");
  assert.equal(sleep.at, at("2026-10-14T14:00:05Z"));
  assert.equal(wakeRequests.type, "Wake Requests");
  assert.equal(wake.type, "Wake");
  assert.match(wake.details, /^DarkWake to FullWake/u);
});

test("older logs padded with spaces instead of a tab are read the same way", () => {
  const [sleep] = parsePmsetLog(SLEEP.replace("\t", "  "));
  assert.equal(sleep.type, "Sleep");
  assert.match(sleep.details, /^Entering Sleep state/u);
});

test("the stamped current-assertions summary header is not an event", () => {
  // Live line from this Mac's `pmset -g log` (2026-10-14).
  const header = "2026-10-14 07:14:20 -0400 : Showing all currently held IOKit power assertions";
  assert.deepEqual(parsePmsetLog([header, SLEEP].join("\n")).map((entry) => entry.type), ["Sleep"]);
});

test("Chrome's Video Wake Lock, Wake Requests and WakeDetails lines are not wakes", () => {
  const log = [CHROME_WAKE_LOCK, CHROME_WAKE_LOCK_RELEASED, WAKE_REQUESTS, WAKE_DETAILS, "Time stamp  Domain  Message", ""].join("\n");
  // The filter this replaces, /\s(Sleep|Wake|DarkWake)\s/, took both Chrome assertions and the
  // Wake Requests line as wakes.
  assert.equal(log.split("\n").filter((line) => /\s(Sleep|Wake|DarkWake)\s/u.test(line)).length, 3);
  assert.deepEqual(sleepWakeEntries(log), []);
});

test("a real sleep pairs with the powerMonitor suspend and resume: Sleep, then a full Wake", () => {
  const log = [CHROME_WAKE_LOCK, SLEEP, DARK_WAKE, WAKE_REQUESTS, WAKE, WAKE_DETAILS].join("\n");
  assert.deepEqual(sleepWakeEntries(log).map((entry) => entry.type), ["Sleep", "DarkWake", "Wake"]);
  const pair = findSleepWakePair(sleepWakeEntries(log), { suspendAt: SUSPEND, resumedAt: RESUME });
  assert.ok(pair);
  assert.equal(pair.sleep.line, SLEEP);
  assert.equal(pair.wake.line, WAKE);
});

test("a Sleep without a full Wake does not pass (the old check needed only a Sleep line)", () => {
  const entries = sleepWakeEntries([CHROME_WAKE_LOCK, SLEEP, DARK_WAKE, WAKE_REQUESTS].join("\n"));
  assert.equal(findSleepWakePair(entries, { suspendAt: SUSPEND, resumedAt: RESUME }), undefined);
});

test("a Wake without a Sleep, or Chrome's wake lock next to a Sleep, does not pass", () => {
  assert.equal(findSleepWakePair(sleepWakeEntries(WAKE), { suspendAt: SUSPEND, resumedAt: RESUME }), undefined);
  const lockOnly = sleepWakeEntries([SLEEP, CHROME_WAKE_LOCK.replace("00:28:06", "10:00:30")].join("\n"));
  assert.equal(findSleepWakePair(lockOnly, { suspendAt: SUSPEND, resumedAt: RESUME }), undefined);
});

test("a sleep and wake from before the run, or after the resume, do not count", () => {
  const entries = sleepWakeEntries([SLEEP, WAKE].join("\n"));
  const later = { suspendAt: at("2026-10-14T10:30:00-04:00"), resumedAt: at("2026-10-14T10:31:00-04:00") };
  assert.equal(findSleepWakePair(entries, later), undefined, "an old pair 30 minutes earlier");
  const earlier = { suspendAt: at("2026-10-14T09:50:00-04:00"), resumedAt: at("2026-10-14T09:51:00-04:00") };
  assert.equal(findSleepWakePair(entries, earlier), undefined, "a pair after the resume");
  const nearlyBefore = sleepWakeEntries([SLEEP.replace("10:00:05", "09:59:00"), WAKE.replace("10:00:30", "09:59:30")].join("\n"));
  assert.equal(
    findSleepWakePair(nearlyBefore, { suspendAt: SUSPEND, resumedAt: RESUME }),
    undefined,
    "a pair that ended before this suspend, even inside the slack",
  );
  assert.equal(findSleepWakePair(entries, { suspendAt: RESUME, resumedAt: SUSPEND }), undefined, "resume before suspend");
  assert.equal(findSleepWakePair(entries, { suspendAt: Number.NaN, resumedAt: RESUME }), undefined);
});

// ── Layout-independent corroboration (repair round 2) ──────────────────────────────────────────
// Copied from this Mac on 2026-10-14 (it has never slept since boot on 2026-10-05).
const LIVE_STATS = "Sleep Count:0\nDark Wake Count:0\nUser Wake Count:0\n";
const LIVE_SYSCTL =
  "kern.sleeptime: { sec = 0, usec = 0 } Wed Dec 31 19:00:00 1969\n" +
  "kern.waketime: { sec = 0, usec = 0 } Wed Dec 31 19:00:00 1969\n";
const LIVE_BOOTTIME = "kern.boottime: { sec = 1791238298, usec = 936248 } Mon Oct  5 18:11:38 2026\n";
// The same layouts after one sleep at 10:00:05 and a wake at 10:00:30 (written for this test).
const SLEPT_STATS = "Sleep Count:1\nDark Wake Count:1\nUser Wake Count:1\n";
const SLEPT_SYSCTL =
  `kern.sleeptime: { sec = ${at("2026-10-14T10:00:05-04:00") / 1000}, usec = 250000 } Wed Oct 14 10:00:05 2026\n` +
  `kern.waketime: { sec = ${at("2026-10-14T10:00:30-04:00") / 1000}, usec = 0 } Wed Oct 14 10:00:30 2026\n`;
const WINDOW = { suspendAt: SUSPEND, resumedAt: RESUME };
const never = osSleepSnapshot({ statsText: LIVE_STATS, sysctlText: LIVE_SYSCTL, takenAt: SUSPEND - 60_000 });
const slept = osSleepSnapshot({ statsText: SLEPT_STATS, sysctlText: SLEPT_SYSCTL, takenAt: RESUME + 60_000 });

test("pmset -g stats and sysctl times parse in this Mac's live layout", () => {
  assert.deepEqual(parsePmsetStats(LIVE_STATS), { sleepCount: 0, darkWakeCount: 0, userWakeCount: 0 });
  assert.deepEqual(parseSysctlTimes(LIVE_SYSCTL), { "kern.sleeptime": 0, "kern.waketime": 0 });
  assert.deepEqual(parseSysctlTimes(LIVE_BOOTTIME), { "kern.boottime": 1791238298936 });
  assert.deepEqual(parsePmsetStats("unexpected"), { sleepCount: undefined, darkWakeCount: undefined, userWakeCount: undefined });
});

test("the OS counters see no sleep on a Mac that never slept, and see a sleep in the window", () => {
  assert.equal(osSleepEvidence(never, never, WINDOW).slept, false);
  const evidence = osSleepEvidence(never, slept, WINDOW);
  assert.equal(evidence.slept, true);
  assert.equal(evidence.sleepCountDelta, 1);
  assert.equal(evidence.sleepTimeInWindow, true);
  // Either source alone is enough to say the OS slept.
  const countOnly = { ...slept, sleepTime: 0, wakeTime: 0 };
  assert.equal(osSleepEvidence(never, countOnly, WINDOW).slept, true);
  const timeOnly = { ...slept, stats: never.stats };
  assert.equal(osSleepEvidence(never, timeOnly, WINDOW).slept, true);
});

test("a kernel sleep time from before the run, outside the window or unchanged does not count", () => {
  const old = osSleepSnapshot({
    statsText: LIVE_STATS,
    sysctlText: SLEPT_SYSCTL.replace(/sec = (\d+), usec = 250000/u, (_, sec) => `sec = ${Number(sec) - 3_600}, usec = 0`),
  });
  assert.equal(osSleepEvidence(old, old, WINDOW).slept, false, "unchanged since before the run");
  assert.equal(osSleepEvidence(never, old, WINDOW).slept, false, "an hour before the suspend");
  const after = { ...slept, stats: never.stats, sleepTime: RESUME + 10_000, wakeTime: RESUME + 20_000 };
  assert.equal(osSleepEvidence(never, after, WINDOW).slept, false, "after the resume");
  const wakeBeforeSleep = { ...slept, stats: never.stats, wakeTime: slept.sleepTime - 1 };
  assert.equal(osSleepEvidence(never, wakeBeforeSleep, WINDOW).slept, false, "no wake after the sleep");
});

test("the real-sleep verdict needs the pmset pair AND an OS counter, with distinct failure reasons", () => {
  const log = [CHROME_WAKE_LOCK, SLEEP, DARK_WAKE, WAKE_REQUESTS, WAKE, WAKE_DETAILS].join("\n");
  const pair = findSleepWakePair(sleepWakeEntries(log), WINDOW);
  assert.deepEqual(realSleepVerdict({ pair, evidence: osSleepEvidence(never, slept, WINDOW) }), {
    pass: true,
    reason: "pmset-pair-and-os-counters",
  });
  assert.equal(realSleepVerdict({ pair, evidence: osSleepEvidence(never, never, WINDOW) }).reason, "os-counters-disagree");
  assert.equal(realSleepVerdict({ pair: undefined, evidence: osSleepEvidence(never, never, WINDOW) }).reason, "no-real-sleep");
});

test("regression: a real sleep logged in a layout the parser does not read fails as unrecognized and keeps the raw lines", () => {
  // Residual risk from verifier report wf-r791-g1: the live Sleep/Wake line layout was never seen on
  // this Mac. Suppose a macOS release separates the type column by a single space.
  const oddSleep = SLEEP.replace(/Sleep {15}\t/u, "Sleep ");
  const oddWake = WAKE.replace(/Wake {16}\t/u, "Wake ");
  const log = [CHROME_WAKE_LOCK, oddSleep, oddWake].join("\n");
  const pair = findSleepWakePair(sleepWakeEntries(log), WINDOW);
  assert.equal(pair, undefined, "the strict parser does not guess");
  const verdict = realSleepVerdict({ pair, evidence: osSleepEvidence(never, slept, WINDOW) });
  assert.deepEqual(verdict, { pass: false, reason: "pmset-layout-unrecognized" });
  // The raw window lines kept for the receipt contain both lines and no Assertions line.
  const lines = pmsetWindowLines(log, { from: SUSPEND - 120_000, to: RESUME + 120_000 });
  assert.deepEqual(lines, [oddSleep, oddWake]);
});

// ── Live check on this Mac (macOS only) ────────────────────────────────────────────────────────
// Reads the live `pmset -g log`, `pmset -g stats` and sysctl values. Every timestamped log line must
// split into a known event type, and once the Mac has slept inside the log's span the parser must
// find that Sleep and a later wake in the live log (this runs again after the owner's real sleep).
const KNOWN_TYPES = new Set([
  "Assertions", "Sleep", "Wake", "DarkWake", "Start", "Notification", "Wake Requests", "WakeDetails",
  "Kernel Client Acks", "PM Client Acks", "Failure", "SleepService", "Summary", "HibernateStats",
  "AppNotify", "Restart", "ShutdownCause", "Timed out", "PowerButton", "Sleep Service",
  // Seen in this Mac's live log on 2026-10-17 (newer macOS sleep-services and battery-health lines).
  "BatteryHealth", "WakeTime", "com.apple.sleepservices.sessionStarted", "com.apple.sleepservices.sessionTerminated",
]);
test("live: this Mac's pmset log, stats and kernel sleep times parse", { skip: process.platform !== "darwin", timeout: 120_000 }, async (t) => {
  const [{ stdout: logText }, { stdout: statsText }, { stdout: sysctlText }] = await Promise.all([
    exec("/usr/bin/pmset", ["-g", "log"], { maxBuffer: 512 * 1024 * 1024 }),
    exec("/usr/bin/pmset", ["-g", "stats"]),
    exec("/usr/sbin/sysctl", ["kern.sleeptime", "kern.waketime", "kern.boottime"]),
  ]);
  // Event lines only: the stamped ": Showing all currently held IOKit power assertions" summary
  // header is skipped by the parser (found by this live check on 2026-10-14).
  const stamped = logText.split("\n").filter((line) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4} (?!: )/u.test(line));
  const entries = parsePmsetLog(logText);
  assert.equal(entries.length, stamped.length, "every timestamped event line parses");
  const unknown = [...new Set(entries.map((entry) => entry.type))].filter((type) => !KNOWN_TYPES.has(type));
  assert.deepEqual(unknown, [], "every event type is a known pmset type");
  const stats = parsePmsetStats(statsText);
  for (const [key, value] of Object.entries(stats)) assert.ok(Number.isInteger(value), `${key} parsed: ${statsText}`);
  const times = parseSysctlTimes(sysctlText);
  assert.ok(times["kern.boottime"] > Date.parse("2020-01-01") && times["kern.boottime"] < Date.now(), sysctlText);
  assert.ok(Number.isFinite(times["kern.sleeptime"]) && Number.isFinite(times["kern.waketime"]), sysctlText);
  const firstStamp = entries[0]?.at ?? Number.POSITIVE_INFINITY;
  const sleepTime = times["kern.sleeptime"];
  console.log(
    `live: ${entries.length} log lines, types ${JSON.stringify([...new Set(entries.map((entry) => entry.type))])}, ` +
      `stats ${JSON.stringify(stats)}, kern.sleeptime ${sleepTime}, kern.waketime ${times["kern.waketime"]}`,
  );
  if (sleepTime > 0 && sleepTime >= firstStamp) {
    const live = sleepWakeEntries(logText);
    // The kernel can retain a sleep timestamp after powerd has lost the matching log entries.
    // Skip only the live correlation in that case. Fixture-based qualification still requires both.
    await t.test("retained powerd events correlate with kernel sleep", {
      skip: live.length === 0 ? "pmset retained no sleep or wake entries" : false,
    }, () => {
      const sleep = live.find((entry) => entry.type === "Sleep" && Math.abs(entry.at - sleepTime) <= 120_000);
      assert.ok(sleep, `kern.sleeptime ${new Date(sleepTime).toISOString()} has a parsed live Sleep line`);
      const wake = live.find((entry) => (entry.type === "Wake" || entry.type === "DarkWake") && entry.at >= sleep.at);
      assert.ok(wake, "a parsed live wake follows that Sleep");
    });
  } else {
    assert.equal(stats.sleepCount === 0 || sleepTime < firstStamp, true);
  }
});
