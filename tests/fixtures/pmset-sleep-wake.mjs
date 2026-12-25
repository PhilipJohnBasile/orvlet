// Strict reading of `pmset -g log` for the row-791 owner real-sleep check
// (tests/sleep-interrupted-turn.electron.mjs, ORVLET_ROW791_REAL_SLEEP=1).
//
// A `pmset -g log` line is "<YYYY-MM-DD HH:MM:SS +ZZZZ> <event type, space padded>\t<details>". Only
// the event-type column decides what a line is: `Sleep`, `Wake` and `DarkWake` exactly. Words in the
// details never count, so Chrome's "Video Wake Lock" assertions, "Wake Requests" and "WakeDetails"
// lines are not wakes.

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2}) (.*)$/u;
export const SLEEP_WAKE_TYPES = new Set(["Sleep", "Wake", "DarkWake"]);

/** Every timestamped line as `{ at, type, details, line }`; other lines are skipped. */
export function parsePmsetLog(text) {
  const entries = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.replace(/\s+$/u, "");
    const match = LINE.exec(line);
    if (!match) continue;
    const at = Date.parse(`${match[1]}T${match[2]}${match[3]}:${match[4]}`);
    if (!Number.isFinite(at)) continue;
    const rest = match[5];
    // The current-assertions summary at the end of the output is stamped too
    // ("<stamp> : Showing all currently held IOKit power assertions"); it is not an event.
    if (rest.startsWith(": ")) continue;
    // The type column ends at a tab; older logs pad with two or more spaces instead.
    const tab = rest.indexOf("\t");
    const split = tab >= 0 ? tab : rest.search(/ {2,}/u);
    const type = (split >= 0 ? rest.slice(0, split) : rest).trim();
    const details = split >= 0 ? rest.slice(split).trim() : "";
    entries.push({ at, type, details, line });
  }
  return entries;
}

/** Only the Sleep, Wake and DarkWake events. */
export function sleepWakeEntries(text) {
  return parsePmsetLog(text).filter((entry) => SLEEP_WAKE_TYPES.has(entry.type));
}

/**
 * The OS sleep and the user wake that belong to one powerMonitor suspend/resume pair: a `Sleep`
 * from `slackMs` before the suspend up to the resume, then a full `Wake` (not a DarkWake: the owner
 * wakes and unlocks the Mac) after that Sleep and after the suspend, and no later than `slackMs`
 * after the resume (an earlier sleep and wake before the run never count). pmset
 * stamps whole seconds, so the bounds allow one second either way. Returns `undefined` when there
 * is no such pair.
 */
export function findSleepWakePair(entries, { suspendAt, resumedAt, slackMs = 120_000 }) {
  if (!Number.isFinite(suspendAt) || !Number.isFinite(resumedAt) || resumedAt < suspendAt) return undefined;
  const second = 1_000;
  const sleeps = entries.filter(
    (entry) => entry.type === "Sleep" && entry.at >= suspendAt - slackMs && entry.at <= resumedAt + second,
  );
  for (const sleep of sleeps.reverse()) {
    const wake = entries.find(
      (entry) =>
        entry.type === "Wake" &&
        entry.at >= Math.max(sleep.at, suspendAt - second) &&
        entry.at <= resumedAt + slackMs,
    );
    if (wake) return { sleep, wake };
  }
  return undefined;
}

// ── Layout-independent corroboration ───────────────────────────────────────────────────────────
// The `pmset -g log` line layout above could only be checked against this Mac's live Assertions
// lines: the Mac has never slept, so no live Sleep or Wake line exists. Two OS sources that do not
// depend on that layout therefore corroborate a real sleep, and they also tell a real sleep the
// parser missed (a layout it does not read) apart from no sleep at all:
// - `pmset -g stats`: powerd's counters since boot ("Sleep Count:0", "Dark Wake Count:0",
//   "User Wake Count:0" on this Mac, 2026-10-14);
// - `sysctl kern.sleeptime kern.waketime`: the kernel's calendar time of the last sleep and wake
//   ("kern.sleeptime: { sec = 0, usec = 0 } Wed Dec 31 19:00:00 1969" on this Mac; the same struct
//   timeval layout as kern.boottime).

/** `pmset -g stats` → `{ sleepCount, darkWakeCount, userWakeCount }`; a missing counter is undefined. */
export function parsePmsetStats(text) {
  const read = (label) => {
    const match = new RegExp(`^${label}:\\s*(\\d+)\\s*$`, "mu").exec(String(text));
    return match ? Number(match[1]) : undefined;
  };
  return { sleepCount: read("Sleep Count"), darkWakeCount: read("Dark Wake Count"), userWakeCount: read("User Wake Count") };
}

/** `sysctl <names>` output → `{ name: epochMs }` for every `{ sec = N, usec = M }` value (0 stays 0). */
export function parseSysctlTimes(text) {
  const times = {};
  for (const match of String(text).matchAll(/^([\w.]+): \{ sec = (\d+), usec = (\d+) \}/gmu)) {
    times[match[1]] = Number(match[2]) * 1_000 + Math.floor(Number(match[3]) / 1_000);
  }
  return times;
}

/** One snapshot of the layout-independent sources. */
export function osSleepSnapshot({ statsText, sysctlText, takenAt = Date.now() }) {
  const times = parseSysctlTimes(sysctlText);
  return {
    takenAt,
    stats: parsePmsetStats(statsText),
    sleepTime: times["kern.sleeptime"],
    wakeTime: times["kern.waketime"],
  };
}

/**
 * Whether the OS itself recorded a sleep between two snapshots that belongs to the powerMonitor
 * suspend/resume: powerd's Sleep Count went up, or the kernel's last sleep time moved into the
 * window [suspend - slack, resume + 1 s] with a wake time after it. Reads no `pmset -g log` line.
 */
export function osSleepEvidence(before, after, { suspendAt, resumedAt, slackMs = 120_000 }) {
  const second = 1_000;
  const delta = (key) =>
    Number.isFinite(before?.stats?.[key]) && Number.isFinite(after?.stats?.[key]) ? after.stats[key] - before.stats[key] : undefined;
  const sleepCountDelta = delta("sleepCount");
  const sleepTimeInWindow =
    Number.isFinite(after?.sleepTime) &&
    after.sleepTime > 0 &&
    after.sleepTime !== before?.sleepTime &&
    after.sleepTime >= suspendAt - slackMs &&
    after.sleepTime <= resumedAt + second &&
    Number.isFinite(after?.wakeTime) &&
    after.wakeTime >= after.sleepTime;
  return {
    slept: (sleepCountDelta ?? 0) >= 1 || sleepTimeInWindow,
    sleepCountDelta,
    darkWakeCountDelta: delta("darkWakeCount"),
    userWakeCountDelta: delta("userWakeCount"),
    sleepTimeInWindow,
    sleepTime: after?.sleepTime,
    wakeTime: after?.wakeTime,
  };
}

/** Lines of `pmset -g log` stamped inside [from, to] that are not Assertions, raw, for a receipt. */
export function pmsetWindowLines(text, { from, to }) {
  return parsePmsetLog(text)
    .filter((entry) => entry.type !== "Assertions" && entry.at >= from && entry.at <= to)
    .map((entry) => entry.line);
}

/**
 * The owner real-sleep verdict. It passes only when the `pmset -g log` Sleep/full-Wake pair is found
 * AND a layout-independent OS source agrees that a sleep happened. The failure reasons are distinct:
 * - `no-real-sleep`: neither source saw a sleep (only the screen was locked, or an assertion kept
 *   the Mac awake);
 * - `pmset-layout-unrecognized`: the OS counters show a real sleep but the parser found no pair, so
 *   the live line layout differs from the one this module reads; the raw window lines are kept;
 * - `os-counters-disagree`: the parser found a pair but neither OS counter moved.
 */
export function realSleepVerdict({ pair, evidence }) {
  if (pair && evidence.slept) return { pass: true, reason: "pmset-pair-and-os-counters" };
  if (!pair && evidence.slept) return { pass: false, reason: "pmset-layout-unrecognized" };
  if (pair && !evidence.slept) return { pass: false, reason: "os-counters-disagree" };
  return { pass: false, reason: "no-real-sleep" };
}
