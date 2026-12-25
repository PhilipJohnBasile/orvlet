// Time-zone-aware relative dates for memory recall (row 2521, specs/memory-recall-time.md).
// "today", "yesterday", "N days ago", "last <weekday>" and "last week" are resolved against a given instant in a
// given IANA time zone, and the resolved calendar date is returned so the UI can show it.

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export interface ResolvedRelativeDate {
  /** Calendar date in the zone, YYYY-MM-DD. */
  date: string;
  /** Inclusive end of the range for "last week" style phrases, else the same as date. */
  endDate: string;
}

function zoneDate(instant: Date, timeZone: string): { y: number; m: number; d: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "long" }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { y: Number(get("year")), m: Number(get("month")), d: Number(get("day")), weekday: WEEKDAYS.indexOf(get("weekday").toLowerCase()) };
}

function shift(y: number, m: number, d: number, days: number): string {
  const moved = new Date(Date.UTC(y, m - 1, d + days));
  return moved.toISOString().slice(0, 10);
}

/** The phrase resolved in `timeZone`, or undefined when it is not a supported relative phrase. */
export function resolveRelativeDate(phrase: string, now: Date, timeZone: string): ResolvedRelativeDate | undefined {
  const text = phrase.trim().toLowerCase();
  const { y, m, d, weekday } = zoneDate(now, timeZone);
  const day = (offset: number): ResolvedRelativeDate => {
    const date = shift(y, m, d, offset);
    return { date, endDate: date };
  };
  if (text === "today") return day(0);
  if (text === "yesterday") return day(-1);
  const ago = /^(\d{1,3}) days? ago$/u.exec(text);
  if (ago) return day(-Number(ago[1]));
  const last = /^last (sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/u.exec(text);
  if (last) {
    const target = WEEKDAYS.indexOf(last[1]!);
    const back = ((weekday - target + 7) % 7) || 7;
    return day(-back);
  }
  if (text === "last week") {
    // The previous Monday-to-Sunday week.
    const sinceMonday = (weekday + 6) % 7;
    return { date: shift(y, m, d, -sinceMonday - 7), endDate: shift(y, m, d, -sinceMonday - 1) };
  }
  return undefined;
}
