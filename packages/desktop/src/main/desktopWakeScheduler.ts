// Waking the Mac for scheduled tasks (specs/scheduled-tasks.md, "Waking the Mac"). macOS schedules a
// wake only for root (`pmset schedule wake`). Orvlet installs no privileged helper and never asks in
// the background: only the user's Schedule wakes / Remove wakes click runs pmset, once, through the
// macOS administrator dialog, for every upcoming run in the next 48 hours. The wakes Orvlet set are
// saved in settings so they can be removed after a restart. Electron-free; the runner is injected.
import { execFile } from "node:child_process";
import type { WakeSchedulerState } from "@orvlet/shared/wake-scheduler";

/** Wake this long before the run so the network and the app are up when it starts. */
export const WAKE_LEAD_MS = 60_000;
/** The administrator dialog waits this long for the user before the request is dropped. */
export const PRIVILEGED_TIMEOUT_MS = 120_000;
/**
 * A run must be further away than the dialog can take plus a margin; otherwise the wake could be
 * set after its own time.
 */
export const WAKE_MIN_AHEAD_MS = PRIVILEGED_TIMEOUT_MS + 3 * 60_000;
/** At most this many wakes are set by one click. */
export const MAX_WAKES = 12;
/**
 * `cancelled`: the user cancelled the dialog, nothing ran. `timedOut`: osascript was stopped at
 * PRIVILEGED_TIMEOUT_MS, possibly while pmset was running, so some changes may have been made.
 * `failed`: osascript reported another error (pmset exits non-zero on failure, for example 1 when not
 * root and 70 for a bad date, but each command's result is captured in the output instead).
 */
export type PrivilegedResult =
  | { status: "ok"; output: string }
  | { status: "cancelled" }
  | { status: "timedOut" }
  | { status: "failed" };

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** pmset's date format, in the Mac's local time: `MM/dd/yy HH:mm:ss`. Pure. */
export function formatPmsetDate(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())}/${pad(date.getFullYear() % 100)} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** The wake time for a run: one minute earlier, on a whole minute. Pure. */
export function wakeTimeForRun(runAt: number): number {
  const target = runAt - WAKE_LEAD_MS;
  return target - (target % 60_000);
}

/**
 * A local wall-clock time that happens twice (the interval repeated when the UTC offset goes back,
 * whatever its length: an hour in most zones, 30 minutes on Lord Howe Island): pmset takes local
 * times, so such a wake would be ambiguous. The offset change is read from the zone itself, 12 hours
 * either side (no zone changes its offset twice within a day). Pure for a given time zone.
 */
export function isAmbiguousLocalTime(timestamp: number): boolean {
  const wall = formatPmsetDate(timestamp);
  const offsets = new Set([-12, 0, 12].map((hours) => new Date(timestamp + hours * 3_600_000).getTimezoneOffset()));
  for (const a of offsets) {
    for (const b of offsets) {
      const shift = Math.abs(a - b) * 60_000;
      if (shift === 0) continue;
      if (formatPmsetDate(timestamp - shift) === wall || formatPmsetDate(timestamp + shift) === wall) return true;
    }
  }
  return false;
}

/**
 * The wakes for the upcoming runs: distinct, far enough ahead, not in a repeated daylight-saving
 * hour, at most MAX_WAKES. Pure.
 */
export function plannedWakes(runs: readonly number[], now: number): number[] {
  const wakes = new Set<number>();
  for (const run of [...runs].sort((a, b) => a - b)) {
    if (run - now < WAKE_MIN_AHEAD_MS) continue;
    const wake = wakeTimeForRun(run);
    if (isAmbiguousLocalTime(wake)) continue;
    wakes.add(wake);
    if (wakes.size >= MAX_WAKES) break;
  }
  return [...wakes];
}

/**
 * The AppleScript that runs pmset as root after the macOS administrator dialog: cancel the old wakes
 * first, then schedule the new ones. Each command prints `ok:<c|w><index>` or `fail:<c|w><index>`,
 * so a partial success is known exactly. Dates are digits, slashes, spaces and colons only. Pure.
 */
export function buildPmsetScript(input: { wakes: readonly number[]; cancel: readonly number[]; prompt: string }): string {
  const step = (tag: string, command: string) => `${command} >/dev/null 2>&1 && echo ok:${tag} || echo fail:${tag}`;
  const commands = [
    ...input.cancel.map((at, index) => step(`c${index}`, `/usr/bin/pmset schedule cancel wake '${formatPmsetDate(at)}'`)),
    ...input.wakes.map((at, index) => step(`w${index}`, `/usr/bin/pmset schedule wake '${formatPmsetDate(at)}'`)),
  ];
  const escapedPrompt = input.prompt.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
  return `do shell script "${commands.join("; ")}" with administrator privileges with prompt "${escapedPrompt}"`;
}

/**
 * The wake times listed by `pmset -g sched` (read-only, no administrator rights), as local
 * timestamps. Other kinds of events are ignored. Pure for a given time zone.
 */
export function parsePmsetSchedule(output: string): Set<number> {
  const wakes = new Set<number>();
  for (const match of output.matchAll(/^\s*\[\d+\]\s+wake at (\d{2})\/(\d{2})\/(\d{2}|\d{4}) (\d{2}):(\d{2}):(\d{2})/gmu)) {
    const [month, day, rawYear, hours, minutes, seconds] = match.slice(1).map(Number) as [number, number, number, number, number, number];
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    wakes.add(new Date(year, month - 1, day, hours, minutes, seconds).getTime());
  }
  return wakes;
}

/** Reads the power schedule with `pmset -g sched` (no administrator rights); null when it fails. */
export function readPmsetSchedule(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("/usr/bin/pmset", ["-g", "sched"], { timeout: 10_000 }, (error, stdout) => {
      resolve(error ? null : String(stdout));
    });
  });
}

/** Which cancels and wakes succeeded, from the script's output. Pure. */
export function parsePmsetResults(output: string): { cancelled: Set<number>; scheduled: Set<number> } {
  const cancelled = new Set<number>();
  const scheduled = new Set<number>();
  for (const match of output.matchAll(/ok:([cw])(\d+)/gu)) {
    (match[1] === "c" ? cancelled : scheduled).add(Number(match[2]));
  }
  return { cancelled, scheduled };
}

/** Runs the script with osascript. Cancel in the dialog is "cancelled"; the timeout is "timedOut". */
export function runPrivilegedWithOsascript(script: string): Promise<PrivilegedResult> {
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-e", script], { timeout: PRIVILEGED_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (!error) resolve({ status: "ok", output: String(stdout) });
      else if (error.killed) resolve({ status: "timedOut" });
      else if (/-128|User canceled/u.test(String(stderr))) resolve({ status: "cancelled" });
      else resolve({ status: "failed" });
    });
  });
}

function describeTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

export function createWakeScheduler(deps: {
  runPrivileged: (script: string) => Promise<PrivilegedResult>;
  /** Saves the wakes Orvlet set (settings `scheduledWakes`). */
  persist: (wakes: number[]) => Promise<void> | void;
  /** `pmset -g sched` output (read-only), or null. Omitted: the saved list is trusted as is. */
  readSchedule?: () => Promise<string | null>;
  now?: () => number;
  logger?: { info: (message: string) => void; warn: (message: string) => void };
}) {
  const now = deps.now ?? Date.now;
  let upcoming: number[] = [];
  let scheduled: number[] = [];
  let problem: string | null = null;
  /** Wakes a timed-out or failed request may have set; checked against pmset on the next click. */
  let uncertain: number[] = [];
  let busy: Promise<unknown> = Promise.resolve();

  function future(wakes: readonly number[]): number[] {
    const at = now();
    return wakes.filter((wake) => wake > at);
  }

  function state(): WakeSchedulerState {
    return {
      supported: true,
      upcomingRuns: future(upcoming),
      scheduledWakes: future(scheduled),
      ...(problem ? { problem } : {}),
    };
  }

  /**
   * Before each click: keep only the wakes Orvlet set or tried to set that `pmset -g sched` really
   * lists. Only Orvlet's own times are considered; nothing else in the schedule is used.
   */
  async function reconcile(): Promise<void> {
    if (!deps.readSchedule) return;
    const output = await deps.readSchedule().catch(() => null);
    if (output === null) return;
    const listed = parsePmsetSchedule(output);
    const candidates = [...new Set([...future(scheduled), ...future(uncertain)])];
    const next = candidates.filter((wake) => listed.has(wake)).sort((x, y) => x - y);
    uncertain = [];
    if (next.length !== scheduled.length || next.some((wake, index) => wake !== scheduled[index])) {
      scheduled = next;
      await deps.persist(scheduled);
      deps.logger?.info(`[wake] power schedule checked: ${scheduled.length} wake(s) set by Orvlet`);
    }
  }

  async function apply(wakes: number[], prompt: string): Promise<WakeSchedulerState> {
    const cancel = future(scheduled).filter((wake) => !wakes.includes(wake));
    if (wakes.length === 0 && cancel.length === 0) {
      problem = "There is nothing to change.";
      return state();
    }
    const result = await deps.runPrivileged(buildPmsetScript({ wakes, cancel, prompt }));
    if (result.status === "cancelled") {
      problem = "The administrator prompt was cancelled; nothing was changed.";
      return state();
    }
    if (result.status === "timedOut" || result.status === "failed") {
      problem =
        result.status === "timedOut"
          ? "The administrator request did not finish in time; some changes may have been made. The next click checks the power schedule first."
          : "macOS could not change the wake schedule; some changes may have been made. The next click checks the power schedule first.";
      // Remember what may have been set, also across a restart, so it can be checked and removed.
      uncertain = [...new Set([...uncertain, ...wakes])];
      await deps.persist([...new Set([...future(scheduled), ...future(uncertain)])].sort((x, y) => x - y));
      deps.logger?.warn(`[wake] pmset request ${result.status}`);
      return state();
    }
    const done = parsePmsetResults(result.output);
    const removed = cancel.filter((_wake, index) => done.cancelled.has(index));
    const added = wakes.filter((_wake, index) => done.scheduled.has(index));
    // Keep what is really set: old wakes not cancelled stay, new wakes only when pmset accepted them.
    const kept = future(scheduled).filter((wake) => !removed.includes(wake));
    scheduled = [...new Set([...kept, ...added])].sort((x, y) => x - y);
    const failed = cancel.length - removed.length + (wakes.length - added.length);
    problem = failed > 0 ? `${failed} of ${cancel.length + wakes.length} wake changes failed; the list shows what is set.` : null;
    await deps.persist(scheduled);
    deps.logger?.info(`[wake] ${added.length} wake(s) set, ${removed.length} removed, ${failed} failed`);
    return state();
  }

  function serialized(work: () => Promise<WakeSchedulerState>): Promise<WakeSchedulerState> {
    const next = busy.then(work, work);
    busy = next.catch(() => undefined);
    return next;
  }

  return {
    state,
    /** At startup: the wakes saved by an earlier run (nothing is asked). */
    restore(saved: readonly number[] | undefined): void {
      scheduled = future(saved ?? []);
    },
    /** The scheduler's upcoming runs changed. Never asks for anything. */
    setUpcomingRuns(runs: readonly number[]): void {
      upcoming = [...runs];
    },
    /** The user's Schedule wakes click: one administrator dialog for every run in the window. */
    scheduleWakes(): Promise<WakeSchedulerState> {
      return serialized(async () => {
        await reconcile();
        const wakes = plannedWakes(upcoming, now());
        if (wakes.length === 0) {
          problem = "No scheduled run in the next 48 hours is far enough ahead to wake for.";
          return state();
        }
        const first = describeTime(wakes[0]!);
        return apply(wakes, `Orvlet wants to wake this Mac ${wakes.length === 1 ? `at ${first}` : `${wakes.length} times, first at ${first},`} for scheduled tasks.`);
      });
    },
    /** The user's Remove wakes click: cancels the wakes Orvlet set. */
    removeWakes(): Promise<WakeSchedulerState> {
      return serialized(async () => {
        await reconcile();
        return apply([], "Orvlet wants to remove the wakes it scheduled for scheduled tasks.");
      });
    },
  };
}
