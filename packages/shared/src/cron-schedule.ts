/**
 * Five-field cron schedules for routines on a runner (specs/remote-scheduled-routines.md):
 * `minute hour day-of-month month day-of-week` in local time, with `*`, lists, ranges, steps and
 * three-letter month and day names. Day of month and day of week combine as in cron: when both are
 * restricted (neither field starts with "*"), either one matching is enough. 7 is Sunday like 0.
 *
 * Clock changes follow cron (specs/remote-scheduled-routines.md, "Clock changes"): a fixed-time
 * schedule runs a repeated local time once and a skipped local time at the first minute after the
 * change; a schedule whose minute or hour starts with "*" follows the clock.
 *
 * Pure: no file system, process or network access.
 */

export interface CronSchedule {
  readonly expression: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly dayOfMonthRestricted: boolean;
  readonly dayOfWeekRestricted: boolean;
  /** Neither the minute nor the hour field starts with "*" (cron's fixed-time jobs). */
  readonly fixedTime: boolean;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface FieldSpec {
  label: string;
  min: number;
  max: number;
  names?: readonly string[];
  namesStartAt?: number;
}

const FIELDS: readonly FieldSpec[] = [
  { label: "minute", min: 0, max: 59 },
  { label: "hour", min: 0, max: 23 },
  { label: "day of month", min: 1, max: 31 },
  { label: "month", min: 1, max: 12, names: MONTH_NAMES, namesStartAt: 1 },
  { label: "day of week", min: 0, max: 7, names: DAY_NAMES, namesStartAt: 0 },
];

export class CronScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronScheduleError";
  }
}

function parseValue(text: string, field: FieldSpec): number {
  const lower = text.toLowerCase();
  const named = field.names?.indexOf(lower) ?? -1;
  if (named >= 0) return named + (field.namesStartAt ?? 0);
  if (!/^\d{1,2}$/u.test(text)) throw new CronScheduleError(`"${text}" is not a valid ${field.label}.`);
  const value = Number(text);
  if (value < field.min || value > field.max) {
    throw new CronScheduleError(`The ${field.label} ${value} is outside ${field.min}–${field.max}.`);
  }
  return value;
}

function parseField(text: string, field: FieldSpec): { values: Set<number>; restricted: boolean } {
  const values = new Set<number>();
  // As in cron, a field that starts with "*" (also "*/15") does not restrict the day.
  const restricted = !text.startsWith("*");
  for (const item of text.split(",")) {
    if (!item) throw new CronScheduleError(`The ${field.label} field has an empty list item.`);
    const [range, stepText, extra] = item.split("/");
    if (extra !== undefined) throw new CronScheduleError(`"${item}" has more than one step.`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d{1,2}$/u.test(stepText) || Number(stepText) < 1) {
        throw new CronScheduleError(`"${item}" has an invalid step.`);
      }
      step = Number(stepText);
    }
    let start: number;
    let end: number;
    if (range === "*") {
      start = field.min;
      end = field.max;
    } else if (range?.includes("-")) {
      const [from, to, more] = range.split("-");
      if (more !== undefined || !from || !to) throw new CronScheduleError(`"${item}" is not a valid range.`);
      start = parseValue(from, field);
      end = parseValue(to, field);
      if (end < start) throw new CronScheduleError(`The range "${range}" ends before it starts.`);
    } else {
      start = parseValue(range ?? "", field);
      end = stepText === undefined ? start : field.max;
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return { values, restricted };
}

/** Parses a five-field cron expression; throws CronScheduleError with a readable reason. */
export function parseCronSchedule(expression: string): CronSchedule {
  const parts = expression.trim().split(/\s+/u);
  if (parts.length !== 5 || parts.some((part) => part.length === 0)) {
    throw new CronScheduleError(
      "A schedule has five fields: minute hour day-of-month month day-of-week, for example \"0 3 * * *\".",
    );
  }
  const parsed = parts.map((part, index) => parseField(part, FIELDS[index]!));
  const daysOfWeek = new Set([...parsed[4]!.values].map((day) => (day === 7 ? 0 : day)));
  return {
    expression: parts.join(" "),
    minutes: parsed[0]!.values,
    hours: parsed[1]!.values,
    daysOfMonth: parsed[2]!.values,
    months: parsed[3]!.values,
    daysOfWeek,
    dayOfMonthRestricted: parsed[2]!.restricted,
    dayOfWeekRestricted: parsed[4]!.restricted,
    fixedTime: parsed[0]!.restricted && parsed[1]!.restricted,
  };
}

function dayMatches(schedule: CronSchedule, dayOfMonth: number, dayOfWeek: number): boolean {
  const dom = schedule.daysOfMonth.has(dayOfMonth);
  const dow = schedule.daysOfWeek.has(dayOfWeek);
  if (schedule.dayOfMonthRestricted && schedule.dayOfWeekRestricted) return dom || dow;
  if (schedule.dayOfMonthRestricted) return dom;
  if (schedule.dayOfWeekRestricted) return dow;
  return true;
}

/** Whether the schedule fires in the minute that contains `date` (local time). */
export function cronMatches(schedule: CronSchedule, date: Date): boolean {
  return (
    schedule.months.has(date.getMonth() + 1) &&
    dayMatches(schedule, date.getDate(), date.getDay()) &&
    schedule.hours.has(date.getHours()) &&
    schedule.minutes.has(date.getMinutes())
  );
}

/** Whether the schedule names a wall-clock minute that is given as the UTC fields of `wallClock`. */
function wallClockMatches(schedule: CronSchedule, wallClock: Date): boolean {
  return (
    schedule.months.has(wallClock.getUTCMonth() + 1) &&
    dayMatches(schedule, wallClock.getUTCDate(), wallClock.getUTCDay()) &&
    schedule.hours.has(wallClock.getUTCHours()) &&
    schedule.minutes.has(wallClock.getUTCMinutes())
  );
}

const MAX_STEPS = 200_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const SEARCH_LIMIT_MS = 5 * 366 * 24 * HOUR_MS;
/** As in cron, only clock changes smaller than this repeat or skip local times for a schedule. */
const CLOCK_CHANGE_LIMIT_MS = 3 * HOUR_MS;
/** Spacing at which clock changes are looked for; a zone never changes its clock twice within it. */
const CLOCK_CHANGE_SCAN_MS = 6 * HOUR_MS;

/**
 * The start of the minute that contains `ms`. Absolute arithmetic, because zone offsets are whole
 * minutes and Date#setSeconds would move a time in a repeated hour to that hour's first copy.
 */
function floorToMinute(ms: number): number {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

/** Minutes the local clock is behind UTC at `ms` (as Date#getTimezoneOffset). */
function offsetAt(ms: number): number {
  return new Date(ms).getTimezoneOffset();
}

/** Whether the local minute at `ms` already happened earlier, because the clocks went back. */
function isRepeatedLocalMinute(ms: number): boolean {
  const offset = offsetAt(ms);
  const earlierOffset = offsetAt(ms - CLOCK_CHANGE_LIMIT_MS);
  const wentBack = offset - earlierOffset;
  if (wentBack <= 0 || wentBack * MINUTE_MS >= CLOCK_CHANGE_LIMIT_MS) return false;
  // The same wall-clock minute under the earlier offset.
  return offsetAt(ms - wentBack * MINUTE_MS) === earlierOffset;
}

/** The first minute in (low, high] whose offset differs from the offset at `low` (which differs at `high`). */
function changeInstant(low: number, high: number): number {
  const before = offsetAt(low);
  while (high - low > MINUTE_MS) {
    const middle = low + Math.floor((high - low) / (2 * MINUTE_MS)) * MINUTE_MS;
    if (offsetAt(middle) === before) low = middle;
    else high = middle;
  }
  return high;
}

/**
 * Whether the clocks went forward by less than three hours at `change` and skipped a local minute
 * that the schedule names; a fixed-time schedule runs such minutes at `change`.
 */
function skipsNamedMinute(schedule: CronSchedule, change: number): boolean {
  const before = offsetAt(change - MINUTE_MS);
  const skipped = before - offsetAt(change);
  if (skipped <= 0 || skipped * MINUTE_MS >= CLOCK_CHANGE_LIMIT_MS) return false;
  // What the old clock would have read at `change` is the first skipped wall-clock minute.
  const firstSkipped = change - before * MINUTE_MS;
  for (let minute = 0; minute < skipped; minute += 1) {
    if (wallClockMatches(schedule, new Date(firstSkipped + minute * MINUTE_MS))) return true;
  }
  return false;
}

/** The first clock change in (from, to] at which a fixed-time schedule runs skipped minutes. */
function firstSkippedOccurrence(schedule: CronSchedule, from: number, to: number): number | undefined {
  const end = floorToMinute(to);
  for (let low = floorToMinute(from); low < end; ) {
    const high = Math.min(low + CLOCK_CHANGE_SCAN_MS, end);
    if (offsetAt(low) !== offsetAt(high)) {
      const change = changeInstant(low, high);
      if (skipsNamedMinute(schedule, change)) return change;
    }
    low = high;
  }
  return undefined;
}

/** The last clock change in (from, to] at which a fixed-time schedule runs skipped minutes. */
function lastSkippedOccurrence(schedule: CronSchedule, from: number, to: number): number | undefined {
  const start = floorToMinute(from);
  for (let high = floorToMinute(to); high > start; ) {
    const low = Math.max(high - CLOCK_CHANGE_SCAN_MS, start);
    if (offsetAt(low) !== offsetAt(high)) {
      const change = changeInstant(low, high);
      if (skipsNamedMinute(schedule, change)) return change;
    }
    high = low;
  }
  return undefined;
}

/** Whether a fixed-time schedule leaves out the minute at `ms` (the second copy of a repeated time). */
function leftOut(schedule: CronSchedule, ms: number): boolean {
  return schedule.fixedTime && isRepeatedLocalMinute(ms);
}

/**
 * The first instant in (from, to] at which the zone's offset changes, or undefined. Assumes, as the
 * scans above, that a zone never changes its clock twice within CLOCK_CHANGE_SCAN_MS.
 */
function firstClockChange(from: number, to: number): number | undefined {
  let low = from;
  let lowOffset = offsetAt(low);
  while (low < to) {
    const high = Math.min(low + CLOCK_CHANGE_SCAN_MS, to);
    const highOffset = offsetAt(high);
    if (highOffset !== lowOffset) return changeInstant(low, high);
    low = high;
    lowOffset = highOffset;
  }
  return undefined;
}

/** The last instant in (from, to] at which the zone's offset changes, or undefined. */
function lastClockChange(from: number, to: number): number | undefined {
  let high = to;
  let highOffset = offsetAt(high);
  while (high > from) {
    const low = Math.max(high - CLOCK_CHANGE_SCAN_MS, from);
    const lowOffset = offsetAt(low);
    if (lowOffset !== highOffset) return changeInstant(low, high);
    high = low;
    highOffset = lowOffset;
  }
  return undefined;
}

/*
 * The two searches below skip months, days and hours that the schedule does not name. A skip is
 * computed on the wall clock under the offset at the current minute and is cut short at a clock
 * change, where the local time is read again. Date's local constructor is not used for skips: it
 * resolves a repeated local time to its first copy and a skipped one to after the change, so a skip
 * could pass the second copy of an earlier hour (Pacific/Chatham repeats 02:45-03:44) or a named
 * minute right after a change.
 */

/** The first minute in (after, limit] that the schedule names and does not leave out. */
function nextNamedMinute(schedule: CronSchedule, after: number, limit: number): number | undefined {
  let date = floorToMinute(after) + MINUTE_MS;
  for (let step = 0; step < MAX_STEPS && date <= limit; step += 1) {
    const wall = new Date(date - offsetAt(date) * MINUTE_MS);
    const year = wall.getUTCFullYear();
    const month = wall.getUTCMonth();
    const day = wall.getUTCDate();
    let nextWall: number;
    if (!schedule.months.has(month + 1)) {
      nextWall = Date.UTC(year, month + 1, 1);
    } else if (!dayMatches(schedule, day, wall.getUTCDay())) {
      nextWall = Date.UTC(year, month, day + 1);
    } else if (!schedule.hours.has(wall.getUTCHours())) {
      nextWall = Date.UTC(year, month, day, wall.getUTCHours() + 1);
    } else if (!schedule.minutes.has(wall.getUTCMinutes()) || leftOut(schedule, date)) {
      nextWall = wall.getTime() + MINUTE_MS;
    } else {
      return date;
    }
    const next = date + (nextWall - wall.getTime());
    date = next - date > MINUTE_MS ? (firstClockChange(date, next) ?? next) : next;
  }
  return undefined;
}

/** The last minute in (notBefore, notAfter] that the schedule names and does not leave out. */
function latestNamedMinute(schedule: CronSchedule, notAfter: number, notBefore: number): number | undefined {
  let date = floorToMinute(notAfter);
  for (let step = 0; step < MAX_STEPS && date > notBefore; step += 1) {
    const wall = new Date(date - offsetAt(date) * MINUTE_MS);
    const year = wall.getUTCFullYear();
    const month = wall.getUTCMonth();
    const day = wall.getUTCDate();
    let previousWall: number;
    if (!schedule.months.has(month + 1)) {
      previousWall = Date.UTC(year, month, 1) - MINUTE_MS;
    } else if (!dayMatches(schedule, day, wall.getUTCDay())) {
      previousWall = Date.UTC(year, month, day) - MINUTE_MS;
    } else if (!schedule.hours.has(wall.getUTCHours())) {
      previousWall = Date.UTC(year, month, day, wall.getUTCHours()) - MINUTE_MS;
    } else if (!schedule.minutes.has(wall.getUTCMinutes()) || leftOut(schedule, date)) {
      previousWall = wall.getTime() - MINUTE_MS;
    } else {
      return date;
    }
    const previous = date - (wall.getTime() - previousWall);
    // Minutes from a change up to `date` are under this offset; the minute before it is read again.
    const change = date - previous > MINUTE_MS ? lastClockChange(previous, date) : undefined;
    date = change === undefined ? previous : change - MINUTE_MS;
  }
  return undefined;
}

/** The first occurrence strictly after `after`, or undefined within five years. */
export function nextCronOccurrence(schedule: CronSchedule, after: Date): Date | undefined {
  const start = after.getTime();
  const named = nextNamedMinute(schedule, start, start + SEARCH_LIMIT_MS);
  const skipped = schedule.fixedTime ? firstSkippedOccurrence(schedule, start, named ?? start + SEARCH_LIMIT_MS) : undefined;
  const next = skipped ?? named;
  return next === undefined ? undefined : new Date(next);
}

/**
 * The latest occurrence at or before `notAfter` and strictly after `notBefore`, or undefined. Used to
 * run a routine once for the most recent missed occurrence.
 */
export function latestCronOccurrence(
  schedule: CronSchedule,
  notAfter: Date,
  notBefore: Date,
): Date | undefined {
  const named = latestNamedMinute(schedule, notAfter.getTime(), notBefore.getTime());
  const skipped = schedule.fixedTime
    ? lastSkippedOccurrence(schedule, named ?? notBefore.getTime(), notAfter.getTime())
    : undefined;
  const latest = skipped ?? named;
  return latest === undefined ? undefined : new Date(latest);
}
