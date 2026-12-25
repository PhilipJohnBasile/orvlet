// RFC 5545 recurrence rules for scheduled tasks (ledger row 1905; specs/scheduled-tasks.md,
// "Recurrence rules"). A pure evaluator: the Local Host, the scheduler process and the editor all
// compute the same next run times from the same rule text. Times are the Mac's local wall-clock
// times, like cron schedules (a floating DTSTART); TZID is not accepted.
//
// Supported: FREQ=MINUTELY|HOURLY|DAILY|WEEKLY|MONTHLY|YEARLY, INTERVAL, COUNT, UNTIL, BYDAY (with a
// signed ordinal for MONTHLY and YEARLY), BYMONTHDAY (negative counts from the month's end),
// BYMONTH, BYHOUR, BYMINUTE, BYSECOND, BYSETPOS, WKST, and DTSTART. BYWEEKNO, BYYEARDAY and
// SECONDLY are refused by name instead of being ignored.

export type RRuleFrequency = "MINUTELY" | "HOURLY" | "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";

export interface RRuleWeekday {
  /** 0 = Sunday ... 6 = Saturday (the JavaScript convention). */
  weekday: number;
  /** MONTHLY/YEARLY only: 1 = first, -1 = last. */
  ordinal?: number;
}

export interface ParsedRRule {
  frequency: RRuleFrequency;
  interval: number;
  count?: number;
  /** Inclusive end, epoch milliseconds. */
  until?: number;
  byDay?: RRuleWeekday[];
  byMonthDay?: number[];
  byMonth?: number[];
  byHour?: number[];
  byMinute?: number[];
  bySecond?: number[];
  bySetPos?: number[];
  weekStart: number;
  /** First possible occurrence, epoch milliseconds (local floating time). */
  dtstart: number;
}

export type RRuleParseResult = { ok: true; rule: ParsedRRule; normalized: string } | { ok: false; error: string };

const WEEKDAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const FREQUENCIES: readonly RRuleFrequency[] = ["MINUTELY", "HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"];
const UNSUPPORTED_PARTS = ["BYWEEKNO", "BYYEARDAY", "BYEASTER", "RDATE", "EXDATE", "EXRULE"];
const MAX_RULE_LENGTH = 500;
/** Longest search for the next occurrence (periods); a rule with nothing inside returns no run. */
const MAX_PERIOD_SEARCH = 6_000;
const MAX_COUNT_WALK = 200_000;

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** `YYYYMMDDTHHMMSS` of a local time. */
export function formatRRuleLocalTime(ms: number): string {
  const date = new Date(ms);
  return `${pad(date.getFullYear(), 4)}${pad(date.getMonth() + 1)}${pad(date.getDate())}T${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function parseRRuleTime(value: string): { ms: number; utc: boolean } | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/u.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour = "0", minute = "0", second = "0", zulu] = match;
  const numbers = [year, month, day, hour, minute, second].map(Number);
  const [y, mo, d, h, mi, s] = numbers as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const ms = zulu ? Date.UTC(y, mo - 1, d, h, mi, s) : new Date(y, mo - 1, d, h, mi, s).getTime();
  if (!zulu && new Date(ms).getMonth() !== mo - 1) return null;
  return { ms, utc: Boolean(zulu) };
}

function parseIntegerList(name: string, value: string, min: number, max: number, allowNegative: boolean): number[] | string {
  const out: number[] = [];
  for (const piece of value.split(",")) {
    if (!/^[+-]?\d+$/u.test(piece)) return `${name} must be a comma-separated list of whole numbers.`;
    const number = Number(piece);
    const magnitude = Math.abs(number);
    if (magnitude < min || magnitude > max || (!allowNegative && number < 0) || (min > 0 && number === 0)) {
      return `${name} value ${piece} is out of range.`;
    }
    out.push(number);
  }
  return out.length > 0 ? out : `${name} needs at least one value.`;
}

function parseByDay(value: string, frequency: RRuleFrequency): RRuleWeekday[] | string {
  const out: RRuleWeekday[] = [];
  for (const piece of value.split(",")) {
    const match = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/u.exec(piece);
    if (!match) return `BYDAY value ${piece} is not a weekday such as MO or 2TU.`;
    const weekday = WEEKDAY_CODES.indexOf(match[2] as (typeof WEEKDAY_CODES)[number]);
    if (match[1] === undefined) {
      out.push({ weekday });
      continue;
    }
    const ordinal = Number(match[1]);
    if (frequency !== "MONTHLY" && frequency !== "YEARLY") return "A BYDAY ordinal such as 2TU needs FREQ=MONTHLY or FREQ=YEARLY.";
    if (ordinal === 0 || Math.abs(ordinal) > 53) return `BYDAY ordinal ${match[1]} is out of range.`;
    out.push({ weekday, ordinal });
  }
  return out;
}

/**
 * Parses the text a user types: an optional `DTSTART:` line (local floating time) and an `RRULE:`
 * line or the bare `FREQ=...` parts. `fallbackDtstart` is used when no DTSTART is given (the time the
 * task was created or edited). The normalized text is what is stored.
 */
export function parseAutomationRRule(text: string, fallbackDtstart: number): RRuleParseResult {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "Enter a recurrence rule such as FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9." };
  if (trimmed.length > MAX_RULE_LENGTH) return { ok: false, error: "The recurrence rule is too long." };
  // Without a DTSTART line the rule starts at the next whole minute after `fallbackDtstart` (the moment of
  // saving), so the first occurrence is a run still to come and COUNT counts only runs that happen.
  let dtstart = Math.floor(fallbackDtstart / 60_000) * 60_000 + 60_000;
  let ruleText: string | undefined;
  for (const rawLine of trimmed.split(/\r?\n|\\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith("DTSTART")) {
      const colon = line.indexOf(":");
      const params = colon > 0 ? line.slice("DTSTART".length, colon) : "";
      if (colon < 0) return { ok: false, error: "DTSTART needs a value such as DTSTART:20261101T090000." };
      if (/TZID/iu.test(params)) return { ok: false, error: "TZID is not supported: schedules follow this Mac's local time." };
      const parsed = parseRRuleTime(line.slice(colon + 1));
      if (!parsed) return { ok: false, error: "DTSTART must be a local time such as 20261101T090000." };
      if (parsed.utc) return { ok: false, error: "DTSTART in UTC (Z) is not supported: use this Mac's local time." };
      dtstart = parsed.ms;
    } else if (upper.startsWith("RRULE:")) {
      if (ruleText !== undefined) return { ok: false, error: "Only one RRULE is supported." };
      ruleText = line.slice("RRULE:".length);
    } else if (/^[A-Z]+=/u.test(upper) && !UNSUPPORTED_PARTS.some((part) => upper.startsWith(part))) {
      if (ruleText !== undefined) return { ok: false, error: "Only one RRULE is supported." };
      ruleText = line;
    } else if (UNSUPPORTED_PARTS.some((part) => upper.startsWith(part))) {
      return { ok: false, error: `${line.split(/[:;=]/u)[0]} is not supported.` };
    } else {
      return { ok: false, error: `Unrecognized line: ${line.slice(0, 40)}` };
    }
  }
  if (ruleText === undefined) return { ok: false, error: "The recurrence rule needs an RRULE line or FREQ=... parts." };
  // The first occurrence is at whole seconds.
  dtstart = Math.floor(dtstart / 1000) * 1000;
  const parts = new Map<string, string>();
  for (const piece of ruleText.split(";")) {
    if (!piece.trim()) continue;
    const equals = piece.indexOf("=");
    if (equals <= 0) return { ok: false, error: `Rule part ${piece.slice(0, 30)} must look like NAME=value.` };
    const name = piece.slice(0, equals).trim().toUpperCase();
    const value = piece.slice(equals + 1).trim();
    if (parts.has(name)) return { ok: false, error: `${name} appears twice.` };
    parts.set(name, value);
  }
  for (const name of parts.keys()) {
    if (UNSUPPORTED_PARTS.includes(name)) return { ok: false, error: `${name} is not supported.` };
    if (!["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYHOUR", "BYMINUTE", "BYSECOND", "BYSETPOS", "WKST"].includes(name)) {
      return { ok: false, error: `${name} is not a recognized rule part.` };
    }
  }
  const freqText = parts.get("FREQ")?.toUpperCase();
  if (!freqText) return { ok: false, error: "The rule needs FREQ (MINUTELY, HOURLY, DAILY, WEEKLY, MONTHLY or YEARLY)." };
  if (freqText === "SECONDLY") return { ok: false, error: "FREQ=SECONDLY is not supported: the finest schedule is every minute." };
  if (!FREQUENCIES.includes(freqText as RRuleFrequency)) return { ok: false, error: `FREQ=${freqText} is not supported.` };
  const frequency = freqText as RRuleFrequency;
  let interval = 1;
  if (parts.has("INTERVAL")) {
    if (!/^\d+$/u.test(parts.get("INTERVAL")!)) return { ok: false, error: "INTERVAL must be a whole number of at least 1." };
    interval = Number(parts.get("INTERVAL"));
    if (interval < 1 || interval > 10_000) return { ok: false, error: "INTERVAL must be between 1 and 10000." };
  }
  const rule: ParsedRRule = { frequency, interval, weekStart: 1, dtstart };
  if (parts.has("COUNT") && parts.has("UNTIL")) return { ok: false, error: "COUNT and UNTIL cannot be used together." };
  if (parts.has("COUNT")) {
    if (!/^\d+$/u.test(parts.get("COUNT")!) || Number(parts.get("COUNT")) < 1) return { ok: false, error: "COUNT must be a whole number of at least 1." };
    rule.count = Number(parts.get("COUNT"));
    if (rule.count > MAX_COUNT_WALK) return { ok: false, error: "COUNT is too large." };
  }
  if (parts.has("UNTIL")) {
    const until = parseRRuleTime(parts.get("UNTIL")!);
    if (!until) return { ok: false, error: "UNTIL must look like 20261231 or 20261231T235959." };
    // A date-only UNTIL ends at the end of that day.
    rule.until = /T/u.test(parts.get("UNTIL")!) ? until.ms : until.ms + 24 * 3_600_000 - 1000;
  }
  if (parts.has("WKST")) {
    const index = WEEKDAY_CODES.indexOf(parts.get("WKST")!.toUpperCase() as (typeof WEEKDAY_CODES)[number]);
    if (index < 0) return { ok: false, error: "WKST must be a weekday such as MO." };
    rule.weekStart = index;
  }
  if (parts.has("BYDAY")) {
    const byDay = parseByDay(parts.get("BYDAY")!.toUpperCase(), frequency);
    if (typeof byDay === "string") return { ok: false, error: byDay };
    rule.byDay = byDay;
  }
  const lists: Array<[string, keyof ParsedRRule, number, number, boolean]> = [
    ["BYMONTHDAY", "byMonthDay", 1, 31, true],
    ["BYMONTH", "byMonth", 1, 12, false],
    ["BYHOUR", "byHour", 0, 23, false],
    ["BYMINUTE", "byMinute", 0, 59, false],
    ["BYSECOND", "bySecond", 0, 59, false],
    ["BYSETPOS", "bySetPos", 1, 366, true],
  ];
  for (const [name, key, min, max, negative] of lists) {
    const value = parts.get(name);
    if (value === undefined) continue;
    const parsed = parseIntegerList(name, value, min, max, negative);
    if (typeof parsed === "string") return { ok: false, error: parsed };
    (rule as unknown as Record<string, number[]>)[key as string] = parsed;
  }
  if (rule.byMonthDay && frequency === "WEEKLY") return { ok: false, error: "BYMONTHDAY cannot be used with FREQ=WEEKLY." };
  if (rule.bySetPos && !(rule.byDay || rule.byMonthDay || rule.byMonth || rule.byHour || rule.byMinute || rule.bySecond)) {
    return { ok: false, error: "BYSETPOS needs another BY rule part." };
  }
  // Time-of-day defaults come from DTSTART; a rule with no BY part at all keeps its time.
  const normalized = `DTSTART:${formatRRuleLocalTime(dtstart)}\nRRULE:${[...parts.entries()].map(([name, value]) => `${name}=${name === "FREQ" || name === "BYDAY" || name === "WKST" ? value.toUpperCase() : value}`).join(";")}`;
  return { ok: true, rule, normalized };
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month + 1, 0).getDate();
}

function matchesMonthDay(date: Date, byMonthDay: number[]): boolean {
  const last = daysInMonth(date.getFullYear(), date.getMonth());
  return byMonthDay.some((day) => (day > 0 ? date.getDate() === day : date.getDate() === last + day + 1));
}

/** Whether `date` is the n-th (or n-th from last) such weekday of its month or of its year. */
function matchesOrdinalWeekday(date: Date, entry: RRuleWeekday, scope: "month" | "year"): boolean {
  if (date.getDay() !== entry.weekday) return false;
  if (entry.ordinal === undefined) return true;
  const start = scope === "month" ? new Date(date.getFullYear(), date.getMonth(), 1) : new Date(date.getFullYear(), 0, 1);
  const end = scope === "month" ? new Date(date.getFullYear(), date.getMonth() + 1, 0) : new Date(date.getFullYear(), 11, 31);
  const dayMs = 24 * 3_600_000;
  const fromStart = Math.round((new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() - new Date(start.getFullYear(), start.getMonth(), start.getDate()).getTime()) / dayMs);
  const fromEnd = Math.round((new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime() - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / dayMs);
  return entry.ordinal > 0 ? Math.floor(fromStart / 7) + 1 === entry.ordinal : Math.floor(fromEnd / 7) + 1 === -entry.ordinal;
}

function matchesByDay(date: Date, rule: ParsedRRule, scope: "month" | "year"): boolean {
  return (rule.byDay ?? []).some((entry) => matchesOrdinalWeekday(date, entry, scope));
}

function timesOfDay(rule: ParsedRRule, base: Date, frequency: RRuleFrequency): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = [];
  const hours = frequency === "HOURLY" || frequency === "MINUTELY" ? [base.getHours()] : (rule.byHour ?? [base.getHours()]);
  const minutes = frequency === "MINUTELY" ? [base.getMinutes()] : (rule.byMinute ?? [base.getMinutes()]);
  const seconds = rule.bySecond ?? [base.getSeconds()];
  for (const hour of hours) for (const minute of minutes) for (const second of seconds) out.push([hour, minute, second]);
  return out;
}

function applySetPos(times: number[], setPos: number[] | undefined): number[] {
  if (!setPos) return times;
  const picked = new Set<number>();
  for (const position of setPos) {
    const value = position > 0 ? times[position - 1] : times[times.length + position];
    if (value !== undefined) picked.add(value);
  }
  return [...picked].sort((a, b) => a - b);
}

/** The occurrences of period number `period` (0 is the period holding DTSTART), sorted. */
function periodOccurrences(rule: ParsedRRule, period: number): number[] {
  const start = new Date(rule.dtstart);
  const n = period * rule.interval;
  const dayCandidates: Date[] = [];
  const at = (day: Date, [h, m, s]: [number, number, number]) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, s).getTime();
  const monthOk = (date: Date) => !rule.byMonth || rule.byMonth.includes(date.getMonth() + 1);
  if (rule.frequency === "MINUTELY" || rule.frequency === "HOURLY") {
    const base =
      rule.frequency === "MINUTELY"
        ? new Date(start.getFullYear(), start.getMonth(), start.getDate(), start.getHours(), start.getMinutes() + n, start.getSeconds())
        : new Date(start.getFullYear(), start.getMonth(), start.getDate(), start.getHours() + n, start.getMinutes(), start.getSeconds());
    if (!monthOk(base)) return [];
    if (rule.byMonthDay && !matchesMonthDay(base, rule.byMonthDay)) return [];
    if (rule.byDay && !matchesByDay(base, rule, "month")) return [];
    if (rule.byHour && !rule.byHour.includes(base.getHours())) return [];
    if (rule.byMinute && rule.frequency === "MINUTELY" && !rule.byMinute.includes(base.getMinutes())) return [];
    const minutes = rule.frequency === "HOURLY" && rule.byMinute ? rule.byMinute : [base.getMinutes()];
    const seconds = rule.bySecond ?? [base.getSeconds()];
    const out: number[] = [];
    for (const minute of minutes) for (const second of seconds) out.push(new Date(base.getFullYear(), base.getMonth(), base.getDate(), base.getHours(), minute, second).getTime());
    return applySetPos(out.sort((a, b) => a - b), rule.bySetPos);
  }
  if (rule.frequency === "DAILY") {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + n);
    if (monthOk(day) && (!rule.byMonthDay || matchesMonthDay(day, rule.byMonthDay)) && (!rule.byDay || matchesByDay(day, rule, "month"))) dayCandidates.push(day);
  } else if (rule.frequency === "WEEKLY") {
    const first = new Date(start.getFullYear(), start.getMonth(), start.getDate() - ((start.getDay() - rule.weekStart + 7) % 7) + n * 7);
    for (let i = 0; i < 7; i += 1) {
      const day = new Date(first.getFullYear(), first.getMonth(), first.getDate() + i);
      const weekdayOk = rule.byDay ? matchesByDay(day, rule, "month") : day.getDay() === start.getDay();
      if (monthOk(day) && weekdayOk) dayCandidates.push(day);
    }
  } else if (rule.frequency === "MONTHLY") {
    const month = new Date(start.getFullYear(), start.getMonth() + n, 1);
    if (rule.byMonth && !rule.byMonth.includes(month.getMonth() + 1)) return [];
    for (let d = 1; d <= daysInMonth(month.getFullYear(), month.getMonth()); d += 1) {
      const day = new Date(month.getFullYear(), month.getMonth(), d);
      const hasDayRule = rule.byMonthDay !== undefined || rule.byDay !== undefined;
      const dayOk = hasDayRule ? (!rule.byMonthDay || matchesMonthDay(day, rule.byMonthDay)) && (!rule.byDay || matchesByDay(day, rule, "month")) : d === start.getDate();
      if (dayOk) dayCandidates.push(day);
    }
  } else {
    const year = start.getFullYear() + n;
    const hasDayRule = rule.byMonthDay !== undefined || rule.byDay !== undefined;
    for (let m = 0; m < 12; m += 1) {
      const monthAllowed = rule.byMonth ? rule.byMonth.includes(m + 1) : hasDayRule ? true : m === start.getMonth();
      if (!monthAllowed) continue;
      for (let d = 1; d <= daysInMonth(year, m); d += 1) {
        const day = new Date(year, m, d);
        const scope: "month" | "year" = rule.byMonth ? "month" : "year";
        const dayOk = hasDayRule ? (!rule.byMonthDay || matchesMonthDay(day, rule.byMonthDay)) && (!rule.byDay || matchesByDay(day, rule, scope)) : d === start.getDate();
        if (dayOk) dayCandidates.push(day);
      }
    }
  }
  const out: number[] = [];
  for (const day of dayCandidates) for (const time of timesOfDay(rule, start, rule.frequency)) out.push(at(day, time));
  return applySetPos(out.sort((a, b) => a - b), rule.bySetPos);
}

function startingPeriod(rule: ParsedRRule, after: number): number {
  if (rule.count !== undefined || after <= rule.dtstart) return 0;
  const start = new Date(rule.dtstart);
  const date = new Date(after);
  let units: number;
  switch (rule.frequency) {
    case "MINUTELY":
      units = (after - rule.dtstart) / 60_000;
      break;
    case "HOURLY":
      units = (after - rule.dtstart) / 3_600_000;
      break;
    case "DAILY":
      units = (after - rule.dtstart) / 86_400_000;
      break;
    case "WEEKLY":
      units = (after - rule.dtstart) / (7 * 86_400_000);
      break;
    case "MONTHLY":
      units = (date.getFullYear() - start.getFullYear()) * 12 + date.getMonth() - start.getMonth();
      break;
    default:
      units = date.getFullYear() - start.getFullYear();
  }
  return Math.max(0, Math.floor(units / rule.interval) - 2);
}

/** The next `limit` occurrences strictly after `after` (epoch ms), honoring COUNT and UNTIL. */
export function nextRRuleOccurrences(rule: ParsedRRule, after: number, limit = 1): number[] {
  const out: number[] = [];
  let emitted = 0;
  const first = startingPeriod(rule, after);
  const last = first + (rule.count !== undefined ? MAX_COUNT_WALK : MAX_PERIOD_SEARCH);
  for (let period = first; period <= last; period += 1) {
    for (const time of periodOccurrences(rule, period)) {
      if (time < rule.dtstart) continue;
      if (rule.until !== undefined && time > rule.until) return out;
      if (rule.count !== undefined && emitted >= rule.count) return out;
      emitted += 1;
      if (time > after) {
        out.push(time);
        if (out.length >= limit) return out;
      }
    }
    if (rule.count !== undefined && emitted >= rule.count) return out;
  }
  return out;
}

/** Next run of a stored (normalized) rule text after `after`, or null when the rule is over or unreadable. */
export function nextRRuleRunAt(rruleText: string, after: number): number | null {
  const parsed = parseAutomationRRule(rruleText, 0);
  if (!parsed.ok) return null;
  return nextRRuleOccurrences(parsed.rule, after, 1)[0] ?? null;
}

/** The next `count` run times of a stored rule, for the editor's preview. */
export function previewRRuleRuns(rruleText: string, after: number, count = 5): number[] {
  const parsed = parseAutomationRRule(rruleText, 0);
  return parsed.ok ? nextRRuleOccurrences(parsed.rule, after, count) : [];
}
