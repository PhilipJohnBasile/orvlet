// Time awareness of dated memories (specs/memory-review-corrections.md, "Time awareness"). Pure:
// a memory about a plan or an event carries `metadata.eventStart` (and optionally `eventEnd`) as a
// calendar date or an instant; every derived view shows it as upcoming, ongoing or past relative to
// now. The status changes the label only: never salience, layer, text or decay.

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const DAY_MS = 86_400_000;

export interface MemoryEvent {
  start: string;
  end?: string;
}

export type MemoryEventState = "upcoming" | "ongoing" | "past";

export interface MemoryEventStatus {
  state: MemoryEventState;
  /** Whole calendar days to the start (upcoming), to the end (ongoing) or since the end (past). */
  days: number;
  /** For example "past: ended 2026-11-09 (4 days ago)". */
  label: string;
  /** `start/end`, or the start alone. */
  range: string;
}

function isCalendarDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A valid event bound (`YYYY-MM-DD` or an ISO date-time with `Z` or an offset), else undefined. */
export function parseMemoryEventValue(value: unknown): string | undefined {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return undefined;
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (isCalendarDate(trimmed)) return trimmed;
  if (INSTANT_PATTERN.test(trimmed) && isCalendarDate(trimmed.slice(0, 10)) && Number.isFinite(Date.parse(trimmed))) {
    return trimmed;
  }
  return undefined;
}

/** The event of a memory from its metadata; an end before the start is ignored. */
export function parseMemoryEvent(start: unknown, end: unknown): MemoryEvent | undefined {
  const parsedStart = parseMemoryEventValue(start);
  if (!parsedStart) return undefined;
  const parsedEnd = parseMemoryEventValue(end);
  if (!parsedEnd || parsedEnd === parsedStart || boundOrder(parsedEnd, parsedStart) < 0) return { start: parsedStart };
  return { start: parsedStart, end: parsedEnd };
}

function isInstant(value: string): boolean {
  return !DATE_PATTERN.test(value);
}

/** Today's date (`YYYY-MM-DD`) in a time zone; the process's own zone when none is given. */
export function localDateKey(nowMs: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    ...(timeZone ? { timeZone } : {}),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function dateValue(date: string): number {
  const match = DATE_PATTERN.exec(date)!;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/** Calendar days from `from` to `to` (both `YYYY-MM-DD`). */
function dayDifference(from: string, to: string): number {
  return Math.round((dateValue(to) - dateValue(from)) / DAY_MS);
}

/** Orders two bounds by their first instant (a date counts from its UTC midnight; only used for validation). */
function boundOrder(left: string, right: string): number {
  const value = (bound: string) => (isInstant(bound) ? Date.parse(bound) : dateValue(bound));
  return value(left) - value(right);
}

/** The local date of a bound: the date itself, or the instant's date in the time zone. */
function boundDate(bound: string, timeZone?: string): string {
  return isInstant(bound) ? localDateKey(Date.parse(bound), timeZone) : bound;
}

function inDays(days: number): string {
  if (days <= 0) return "later today";
  if (days === 1) return "tomorrow";
  return `in ${days} days`;
}

function daysAgo(days: number): string {
  if (days <= 0) return "earlier today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

function endsIn(days: number): string {
  if (days <= 0) return "ends today";
  if (days === 1) return "ends tomorrow";
  return `ends in ${days} days`;
}

/** Upcoming, ongoing or past at `nowMs`, with an English label; undefined for an undated memory. */
export function memoryEventStatus(
  event: MemoryEvent | undefined,
  nowMs: number,
  timeZone?: string,
): MemoryEventStatus | undefined {
  if (!event) return undefined;
  const today = localDateKey(nowMs, timeZone);
  const end = event.end ?? event.start;
  const single = event.end === undefined;
  const range = single ? event.start : `${event.start}/${end}`;
  const beforeStart = isInstant(event.start) ? nowMs < Date.parse(event.start) : today < event.start;
  const afterEnd = isInstant(end) ? nowMs > Date.parse(end) : today > end;
  if (beforeStart) {
    const days = Math.max(0, dayDifference(today, boundDate(event.start, timeZone)));
    const label = single
      ? `upcoming: on ${event.start} (${inDays(days)})`
      : `upcoming: starts ${event.start} (${inDays(days)}), ends ${end}`;
    return { state: "upcoming", days, label, range };
  }
  if (afterEnd) {
    const days = Math.max(0, dayDifference(boundDate(end, timeZone), today));
    const label = single ? `past: was on ${event.start} (${daysAgo(days)})` : `past: ended ${end} (${daysAgo(days)})`;
    return { state: "past", days, label, range };
  }
  const days = Math.max(0, dayDifference(today, boundDate(end, timeZone)));
  const label = single ? `ongoing: ${event.start} (today)` : `ongoing: until ${end} (${endsIn(days)})`;
  return { state: "ongoing", days, label, range };
}
