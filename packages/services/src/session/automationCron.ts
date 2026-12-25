import { Cron } from "croner";
import type { OrvletAutomation, OrvletAutomationScheduleRule } from "@orvlet/shared";
import { nextRRuleRunAt } from "@orvlet/shared";
import { isValidCronExpr } from "#src/session/automationCronValidation.js";

export { isValidCronExpr } from "#src/session/automationCronValidation.js";

const ONE_SHOT_MISSED_RUN_GRACE_MS = 60 * 1_000;
// One-time fixed-month cron: the target's identification window has just passed. The model's notion of "now" is often stale (the time the following text remains in
// session/Start the round): converting a relative request to an absolute cron time often makes the target minute off by a few minutes to a few decades
// The target is considered a model miscalculation, not a date the user really wants next year: <1min is added immediately; the rest are rejected before writing to the store, with a suggested replacement
// delayMinutes. A 30min window covers real clock drift; values outside the window (such as created after the target month) keep only next year’s meaning.
const ONE_SHOT_STALE_TARGET_WINDOW_MS = 30 * 60 * 1_000;
const FIXED_CALENDAR_CRON = /^\d+\s+\d+\s+\d+\s+\d+\s+\*$/;

/** For a directly submitted scheduleRule, just update the display fields; anchorAt is ignored when comparing. */
export function scheduleRuleDefinition(rule: OrvletAutomationScheduleRule): string {
  return JSON.stringify([
    rule.unit,
    rule.interval,
    rule.hour,
    rule.minute,
    rule.weekdays ? [...rule.weekdays].sort((a, b) => a - b) : null,
    rule.monthDays ? [...rule.monthDays].sort((a, b) => a - b) : null,
    rule.months ? [...rule.months].sort((a, b) => a - b) : null,
    rule.monthlyMode ?? null,
  ]);
}

/** One-time fixed calendar tasks use a target time that has just passed, but it is no longer safe to complete. */
class StaleOneShotAutomationScheduleError extends Error {
  constructor(targetAt: number) {
    super(
      `The time target of a single-time task ( ${new Date(targetAt).toLocaleString()})It has passed; relative time please use delayMinutes, Absolute time, please confirm the next moment`,
    );
    this.name = "StaleOneShotAutomationScheduleError";
  }
}

/**
 * A purely one-time task (not circular and executed a maximum of once). relative delay means a determined target moment,
 * Not interval repetition rule: after missing the window must enter the terminal, not from compatibility scheduleRule
 * (as delayMinutes Falled minute The rules) introduce new implementation commitments.
 */
export function isOneShotAutomation(
  automation: Pick<OrvletAutomation, "recurring" | "maxRuns">,
): boolean {
  return !automation.recurring && (automation.maxRuns ?? 1) <= 1;
}

/**
 * Computes next trigger timestamp from cron expression in local timezone.
 */

/**
 * The calculation cron The next trigger time (millisecond time).
 * @param from The reference time (mile seconds); the lack of current time. return strictly later than from The next time; no future triggering back null.
 */
export function computeNextRunAt(cronExpr: string, from?: number): number | null {
  const cron = new Cron(cronExpr);
  const next = cron.nextRun(from === undefined ? undefined : new Date(from));
  return next ? next.getTime() : null;
}

/**
 * Calculates nextRunAt using precise second-level anchor to avoid cron minute rounding drift.
 */
export function buildRelativeDelaySchedule(
  delayMinutes: number,
  from = Date.now(),
): Pick<OrvletAutomation, "cronExpr" | "scheduleRule"> {
  const target = new Date(from + delayMinutes * 60 * 1_000);
  return {
    cronExpr: `${target.getMinutes()} ${target.getHours()} ${target.getDate()} ${target.getMonth() + 1} *`,
    scheduleRule: {
      unit: "minute",
      interval: delayMinutes,
      hour: target.getHours(),
      minute: target.getMinutes(),
      anchorAt: from,
    },
  };
}

/**
 * The first trigger time for the new construction task. single fixed month cron If you just missed the target minute, the next time will roll to the next year;
 * Only allowing less than one minute tool calls to instantly replace the minute error, and the old targets must be rejected and re-calculated.
 */
export function computeInitialAutomationNextRunAt(
  automation: Pick<OrvletAutomation, "cronExpr" | "recurring" | "scheduleRule"> & { rrule?: string; manualOnly?: boolean },
  from = Date.now(),
): number | null {
  const nextRunAt = computeAutomationNextRunAt(automation, from);
  if (
    automation.rrule ||
    automation.manualOnly ||
    automation.recurring ||
    automation.scheduleRule ||
    !FIXED_CALENDAR_CRON.test(automation.cronExpr.trim())
  ) {
    return nextRunAt;
  }

  const cron = new Cron(automation.cronExpr);
  const previousRun = cron.previousRuns(1, new Date(from))[0]?.getTime();
  const targetAge =
    previousRun !== undefined &&
    from >= previousRun &&
    from - previousRun <= ONE_SHOT_STALE_TARGET_WINDOW_MS
      ? from - previousRun
      : undefined;
  const rolledToNextCalendarOccurrence =
    nextRunAt === null || nextRunAt - from > ONE_SHOT_STALE_TARGET_WINDOW_MS;
  if (targetAge !== undefined && rolledToNextCalendarOccurrence) {
    if (targetAge < ONE_SHOT_MISSED_RUN_GRACE_MS) return from;

    // One-shot schedules in the past beyond the grace window cannot be safely executed and must be rejected.
    throw new StaleOneShotAutomationScheduleError(from - targetAge);
  }
  return nextRunAt;
}

function atTime(date: Date, hour: number, minute: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute, 0, 0);
}

function firstWeekdayOfMonth(year: number, month: number, weekday: number): Date {
  const first = new Date(year, month, 1);
  return new Date(year, month, 1 + ((weekday - first.getDay() + 7) % 7));
}

/** Custom repeat rules for the next run; all calculations are used by local calendar time. */
export function computeScheduleRuleNextRunAt(
  rule: OrvletAutomationScheduleRule,
  from = Date.now(),
): number | null {
  const interval = Math.max(1, Math.floor(rule.interval));
  const anchor = new Date(rule.anchorAt);

  if (rule.unit === "minute") {
    const step = interval * 60 * 1_000;
    // Minutes from Creation/Changes are starting, not like `*/N` cron The next hour of the wall.
    // Always from fixed anchor Proof can be avoided scheduler After the late shipping, the accumulation turns.
    const steps = Math.max(1, Math.floor((from - rule.anchorAt) / step) + 1);
    return rule.anchorAt + steps * step;
  }

  if (rule.unit === "hourly") {
    const base = new Date(anchor);
    base.setMinutes(rule.minute, 0, 0);
    const step = interval * 60 * 60 * 1_000;
    const steps = Math.max(0, Math.floor((from - base.getTime()) / step) + 1);
    return base.getTime() + steps * step;
  }

  if (rule.unit === "daily") {
    for (let index = 0; index < 36_600; index += 1) {
      const date = new Date(
        anchor.getFullYear(),
        anchor.getMonth(),
        anchor.getDate() + index * interval,
      );
      const candidate = atTime(date, rule.hour, rule.minute).getTime();
      if (candidate > from) return candidate;
    }
    return null;
  }

  if (rule.unit === "weekly") {
    const anchorWeek = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
    anchorWeek.setDate(anchorWeek.getDate() - ((anchorWeek.getDay() + 6) % 7));
    const weekdays = [...(rule.weekdays?.length ? rule.weekdays : [1])].sort();
    for (let week = 0; week < 5_220; week += interval) {
      for (const weekday of weekdays) {
        const dayOffset = (weekday + 6) % 7;
        const date = new Date(
          anchorWeek.getFullYear(),
          anchorWeek.getMonth(),
          anchorWeek.getDate() + week * 7 + dayOffset,
        );
        const candidate = atTime(date, rule.hour, rule.minute).getTime();
        if (candidate > from) return candidate;
      }
    }
    return null;
  }

  if (rule.unit === "monthly") {
    // 1200 At the same time, it is a legal monthly interval with the search boundaries; the old is strictly smaller than only checking offset=0,
    // The current month candidates will return wrongly null. The boundary can be calculated 100 The next round of the year.
    for (let offset = 0; offset <= 1_200; offset += interval) {
      const month = new Date(anchor.getFullYear(), anchor.getMonth() + offset, 1);
      const candidates =
        rule.monthlyMode === "weekday"
          ? [firstWeekdayOfMonth(month.getFullYear(), month.getMonth(), rule.weekdays?.[0] ?? 1)]
          : [...(rule.monthDays?.length ? rule.monthDays : [1])]
              .sort((left, right) => left - right)
              .map((day) => new Date(month.getFullYear(), month.getMonth(), day))
              .filter((date) => date.getMonth() === month.getMonth());
      for (const date of candidates) {
        const candidate = atTime(date, rule.hour, rule.minute).getTime();
        if (candidate > from) return candidate;
      }
    }
    return null;
  }

  // yearly: Priority for the month rule.months (1-12 → 0-indexed), The absence of the return of the month (compatible with the old record);
  // Date taken monthDays[0] or the day of the warrant: 2/30, Not a year 2/29 It will roll to the next month, jumping through that year to avoid mistake triggers.
  const targetMonth =
    rule.months?.[0] != null ? (((rule.months[0] - 1) % 12) + 12) % 12 : anchor.getMonth();
  const targetDay = rule.monthDays?.[0] ?? anchor.getDate();
  for (let offset = 0; offset < 400; offset += interval) {
    const date = new Date(anchor.getFullYear() + offset, targetMonth, targetDay);
    if (date.getMonth() !== targetMonth) continue;
    const candidate = atTime(date, rule.hour, rule.minute).getTime();
    if (candidate > from) return candidate;
  }
  return null;
}

/** Infers minute-interval schedule rules (e.g. every N minutes). */
export function inferMinuteIntervalScheduleRule(
  cronExpr: string,
  anchorAt: number,
): OrvletAutomationScheduleRule | undefined {
  const match = /^\*\/([1-9]\d*)\s+\*\s+\*\s+\*\s+\*$/.exec(cronExpr.trim());
  if (!match) return undefined;
  return {
    unit: "minute",
    interval: Number(match[1]),
    hour: new Date(anchorAt).getHours(),
    minute: new Date(anchorAt).getMinutes(),
    anchorAt,
  };
}

/**
 * Analysis cron Five fields. only support 5 The Standard cron (minute hour day-of-month month day-of-week);
 * Return to the purely digital analysis results of the field range ( dow/dom/month)Separate by compound, the compound returns undefined.
 * Failure Returns undefined, The calling party decides to decrease the strategy.
 */
function parseCronFields(cronExpr: string): {
  minute?: number;
  hour?: number;
  monthDays?: number[];
  months?: number[];
  weekdays?: number[];
} {
  const parts = cronExpr.trim().split(/\s+/);
  // noUncheckedIndexedAccess down parts[i] Type contains undefined; Before the disintegration 5 The standard 5 Parts cron to analyze,
  // When the number is not sufficient, return the empty object, by the calling party to the anchorAt Preventing the value (evitaring the value) "0 9" when effective cron).
  const [minuteToken, hourToken, domToken, monthToken, dowToken] = parts;
  if (parts.length < 5 || minuteToken === undefined) return {};
  const parseSingle = (token: string): number | undefined => {
    if (token === "*" || token === "?") return undefined;
    const value = Number(token);
    return Number.isInteger(value) ? value : undefined;
  };
  // The range field supports the comic list (for example) "1,3,5"); Ignoring non-digitals token (as "*/2", "1#1"),
  // These steps/The number expression has exceeded carrier Scene (passing the length exceeds) carrier), Direct down to default value.
  const parseList = (token: string): number[] | undefined => {
    if (token === "*" || token === "?") return undefined;
    const values = token
      .split(",")
      .map((piece) => Number(piece))
      .filter((value) => Number.isInteger(value));
    return values.length > 0 ? values : undefined;
  };
  return {
    minute: parseSingle(minuteToken),
    hour: hourToken === undefined ? undefined : parseSingle(hourToken),
    monthDays: domToken === undefined ? undefined : parseList(domToken),
    months: monthToken === undefined ? undefined : parseList(monthToken),
    weekdays: dowToken === undefined ? undefined : parseList(dowToken),
  };
}

/**
 * Session Custom Repeat carrier (intervalUnit + interval)Become an authority scheduleRule.
 *
 * Normalizes interval units and fields for cron expressions exceeding standard limits.
 * to enter. anchorAt by the calling party ( service)Introduction to Real Creation/The moment of change, the moderators move according to this.
 *
 * compatible cron A lack of field (such as '* * * * *' Return to the security value ( weekday=[1], monthDays=[1],
 * months=It’s a month of time, and it’s guaranteed that the mountain engine can still count the next round, not quietly back null.
 */
export function buildIntervalScheduleRule(
  intervalUnit: OrvletAutomationScheduleRule["unit"],
  interval: number,
  cronExpr: string,
  anchorAt: number,
): OrvletAutomationScheduleRule {
  const fields = parseCronFields(cronExpr);
  const anchor = new Date(anchorAt);
  const minute = fields.minute ?? anchor.getMinutes();
  const hour = fields.hour ?? anchor.getHours();
  const monthDays = fields.monthDays ?? [anchor.getDate()];
  // cron of month/dow is 1-based/0-based Mixed, united to one scheduleRule The engine (see the engine).
  const months = fields.months ?? [anchor.getMonth() + 1];
  const weekdays = fields.weekdays ?? [1];

  switch (intervalUnit) {
    case "minute":
      // The minute interval is completely anchorAt to advance, hour/minute Only to be displayed; retain the time to display the card.
      return {
        unit: "minute",
        interval,
        hour: anchor.getHours(),
        minute: anchor.getMinutes(),
        anchorAt,
      };
    case "hourly":
      // The engine hourly The branch only rule.minute the minute; hour Not involved in calculation (see computeScheduleRuleNextRunAt).
      return { unit: "hourly", interval, hour: 0, minute, anchorAt };
    case "daily":
      return { unit: "daily", interval, hour, minute, anchorAt };
    case "weekly":
      return { unit: "weekly", interval, hour, minute, weekdays, anchorAt };
    case "monthly":
      return {
        unit: "monthly",
        interval,
        hour,
        minute,
        monthDays,
        monthlyMode: "date",
        anchorAt,
      };
    case "yearly":
      return { unit: "yearly", interval, hour, minute, months, monthDays, anchorAt };
    default: {
      // invalid unit It must be rejected in the unified layer, avoiding silence in the database after generating the error rule.
      const exhaustive: never = intervalUnit;
      throw new Error(`Unsupported intervalUnit: ${String(exhaustive)}`);
    }
  }
}

export function computeAutomationNextRunAt(
  automation: Pick<OrvletAutomation, "cronExpr" | "scheduleRule"> & { rrule?: string; manualOnly?: boolean },
  from?: number,
): number | null {
  // A manual-only task has no schedule (ledger row 1781); an RFC 5545 rule replaces cron (row 1905).
  if (automation.manualOnly) return null;
  if (automation.rrule) return nextRRuleRunAt(automation.rrule, from ?? Date.now());
  return automation.scheduleRule
    ? computeScheduleRuleNextRunAt(automation.scheduleRule, from)
    : computeNextRunAt(automation.cronExpr, from);
}
