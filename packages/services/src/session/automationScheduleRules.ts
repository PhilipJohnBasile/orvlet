// Schedule validation and schedule-kind changes of scheduled tasks (split out of automationService.ts):
// the errors the editor shows, the custom repeat rule checks, RFC 5545 rules (ledger row 1905) and the
// move into or out of a recurrence rule or "Run now only" (ledger row 1781).
import { nextRRuleRunAt, parseAutomationRRule } from "@orvlet/shared";
import type {
  OrvletAutomation,
  OrvletAutomationCreateParams,
  OrvletAutomationLifecycleStatus,
  OrvletAutomationScheduleRule,
  OrvletAutomationUpdateParams,
} from "@orvlet/shared";

/** Preserve the invalid expression so the schedule editor can identify it. */
export class InvalidCronExprError extends Error {
  constructor(cronExpr: string) {
    super(`Invalid cron expression "${cronExpr}".`);
    this.name = "InvalidCronExprError";
  }
}

/** Refuse conflicting run limits before they affect an active schedule. */
export class InvalidAutomationMaxRunsUpdateError extends Error {
  constructor(message = "To clear the run limit, enable recurring runs in the same update.") {
    super(message);
    this.name = "InvalidAutomationMaxRunsUpdateError";
  }
}

/** Reject invalid custom repeat rules before storing them. */
export class InvalidAutomationScheduleRuleError extends Error {
  constructor(message: string) {
    super(`Invalid schedule. ${message}`);
    this.name = "InvalidAutomationScheduleRuleError";
  }
}

/** Only one-time tasks accept a delay. The scheduler calculates the actual start time. */
export class InvalidAutomationRelativeDelayError extends Error {
  constructor(message: string) {
    super(`Invalid delay. ${message}`);
    this.name = "InvalidAutomationRelativeDelayError";
  }
}

/** A recurrence rule or manual-only setting that cannot be stored (ledger rows 1905 and 1781). */
export class InvalidAutomationRecurrenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAutomationRecurrenceError";
  }
}

/**
 * Normalizes the RFC 5545 text a user typed and proves it has a next run (ledger row 1905). The
 * stored text carries its DTSTART, so every process computes the same run times from it.
 */
export function normalizeRecurrenceRule(text: string, from: number): { normalized: string; nextRunAt: number } {
  const parsed = parseAutomationRRule(text, from);
  if (!parsed.ok) throw new InvalidAutomationRecurrenceError(parsed.error);
  const nextRunAt = nextRRuleRunAt(parsed.normalized, from);
  if (nextRunAt === null) {
    throw new InvalidAutomationRecurrenceError("This recurrence rule has no upcoming run: check COUNT, UNTIL and the dates it names.");
  }
  return { normalized: parsed.normalized, nextRunAt };
}

const MAX_MONTHLY_AUTOMATION_SCHEDULE_INTERVAL = 1_200;
const AUTOMATION_SCHEDULE_RULE_UNITS = new Set([
  "minute",
  "hourly",
  "daily",
  "weekly",
  "monthly",
  "yearly",
]);

function hasOnlyIntegersInRange(values: number[] | undefined, min: number, max: number): boolean {
  return Boolean(
    values?.length &&
    values.every((value) => Number.isInteger(value) && value >= min && value <= max),
  );
}

export function assertValidAutomationScheduleRule(rule: OrvletAutomationScheduleRule): void {
  if (!AUTOMATION_SCHEDULE_RULE_UNITS.has(rule.unit)) {
    throw new InvalidAutomationScheduleRuleError("Choose a supported repeat unit.");
  }
  if (!Number.isInteger(rule.interval) || rule.interval < 1) {
    throw new InvalidAutomationScheduleRuleError("Enter a whole number of at least 1 for the repeat interval.");
  }
  if (rule.unit === "monthly" && rule.interval > MAX_MONTHLY_AUTOMATION_SCHEDULE_INTERVAL) {
    throw new InvalidAutomationScheduleRuleError(
      `The monthly interval cannot exceed ${MAX_MONTHLY_AUTOMATION_SCHEDULE_INTERVAL.toLocaleString("en-US")} months.`,
    );
  }
  if (!Number.isInteger(rule.hour) || rule.hour < 0 || rule.hour > 23) {
    throw new InvalidAutomationScheduleRuleError("Enter a whole number from 0 to 23 for the hour.");
  }
  if (!Number.isInteger(rule.minute) || rule.minute < 0 || rule.minute > 59) {
    throw new InvalidAutomationScheduleRuleError("Enter a whole number from 0 to 59 for the minute.");
  }
  if (
    rule.monthlyMode !== undefined &&
    rule.monthlyMode !== "date" &&
    rule.monthlyMode !== "weekday"
  ) {
    throw new InvalidAutomationScheduleRuleError("Choose whether to repeat on a date or a weekday each month.");
  }
  if (rule.weekdays && !hasOnlyIntegersInRange(rule.weekdays, 0, 6)) {
    throw new InvalidAutomationScheduleRuleError("Choose at least one weekday. Weekday numbers range from 0 to 6.");
  }
  if (rule.unit === "weekly" && !hasOnlyIntegersInRange(rule.weekdays, 0, 6)) {
    throw new InvalidAutomationScheduleRuleError("Choose at least one weekday for the weekly schedule.");
  }
  if (rule.unit === "monthly") {
    if (rule.monthlyMode === "weekday" && !hasOnlyIntegersInRange(rule.weekdays, 0, 6)) {
      throw new InvalidAutomationScheduleRuleError("Choose at least one weekday for the monthly schedule.");
    }
    if (rule.monthlyMode !== "weekday" && !hasOnlyIntegersInRange(rule.monthDays, 1, 31)) {
      throw new InvalidAutomationScheduleRuleError("Choose at least one day of the month from 1 to 31.");
    }
  }
  if (rule.months && !hasOnlyIntegersInRange(rule.months, 1, 12)) {
    throw new InvalidAutomationScheduleRuleError("Choose at least one month from 1 to 12.");
  }
  if (rule.monthDays && !hasOnlyIntegersInRange(rule.monthDays, 1, 31)) {
    throw new InvalidAutomationScheduleRuleError("Choose at least one day of the month from 1 to 31.");
  }
}


/** Decides how an update changes the schedule kind: into a rule or manual-only, out of one, or neither. */
export async function planScheduleModeChange(
  existing: OrvletAutomation,
  params: OrvletAutomationUpdateParams,
): Promise<
  | { kind: "into"; params: OrvletAutomationUpdateParams; options: { nextRunAt?: number | null; lifecycleStatus?: OrvletAutomation["lifecycleStatus"]; resetRetry?: boolean } }
  | { kind: "out" | "none"; params: OrvletAutomationUpdateParams }
> {
  const wantsManual = params.manualOnly === true;
  const wantsRule = typeof params.rrule === "string" && params.rrule.trim() !== "";
  const leaving = (params.manualOnly === false || params.rrule === null) && (existing.manualOnly === true || Boolean(existing.rrule));
  if (!wantsManual && !wantsRule) {
    if (leaving) {
      if (params.rrule === null && existing.rrule && !params.cronExpr && !params.scheduleRule && params.intervalUnit === undefined) {
        throw new InvalidAutomationRecurrenceError("Choose a repeat setting or cron schedule to leave the recurrence rule.");
      }
      if (params.manualOnly === false && existing.manualOnly && !params.cronExpr && !params.scheduleRule && params.intervalUnit === undefined && !params.rrule) {
        throw new InvalidAutomationRecurrenceError("Choose a schedule for a task that no longer runs only from Run now.");
      }
      const { rrule: _rule, manualOnly: _manual, ...rest } = params;
      return { kind: "out", params: rest };
    }
    const { rrule: _rule, manualOnly: _manual, ...rest } = params;
    return { kind: "none", params: rest };
  }
  if (wantsManual && wantsRule) throw new InvalidAutomationRecurrenceError("Choose either manual or a recurrence rule, not both.");
  if (existing.eventTrigger) throw new InvalidAutomationRecurrenceError("An event-triggered task has no schedule to replace.");
  if (existing.idleConditions) throw new InvalidAutomationRecurrenceError("An idle-time task has no schedule to change.");
  const now = Date.now();
  const base = { ...params, cronExpr: "", scheduleRule: null, recurring: true, maxRuns: null } as OrvletAutomationUpdateParams;
  delete (base as { intervalUnit?: unknown }).intervalUnit;
  delete (base as { interval?: unknown }).interval;
  const revive = existing.lifecycleStatus === "completed" || existing.lifecycleStatus === "failed";
  if (wantsManual) {
    return {
      kind: "into",
      params: { ...base, manualOnly: true, rrule: null, endAt: null },
      options: { nextRunAt: null, resetRetry: true, ...(revive ? { lifecycleStatus: "active" as const } : {}) },
    };
  }
  const rule = normalizeRecurrenceRule(params.rrule!, now);
  const endAt = params.endAt === undefined ? existing.endAt : (params.endAt ?? undefined);
  const ended = endAt !== undefined && rule.nextRunAt > endAt;
  return {
    kind: "into",
    params: { ...base, rrule: rule.normalized, manualOnly: false },
    options: {
      nextRunAt: ended ? null : rule.nextRunAt,
      resetRetry: true,
      ...(ended ? { lifecycleStatus: "completed" as const } : revive ? { lifecycleStatus: "active" as const } : {}),
    },
  };
}



/**
 * A new task whose schedule is "Run now only" (ledger row 1781) or an RFC 5545 rule (ledger row 1905),
 * with the options to store it; undefined for an ordinary cron or repeat task.
 */
export function planSpecialScheduleCreate(
  params: OrvletAutomationCreateParams,
  createdAt: number,
): { params: OrvletAutomationCreateParams; options: { nextRunAt: number | null; lifecycleStatus?: OrvletAutomationLifecycleStatus } } | undefined {
  const { rrule, relativeDelayMinutes, intervalUnit, interval: _interval, ...rest } = params;
  const hasRepeat = params.scheduleRule !== undefined || intervalUnit !== undefined || relativeDelayMinutes !== undefined;
  if (params.manualOnly) {
    if (rrule || hasRepeat) throw new InvalidAutomationRecurrenceError("A task that runs only from Run now has no schedule.");
    return { params: { ...rest, cronExpr: "", recurring: true, maxRuns: undefined, manualOnly: true }, options: { nextRunAt: null } };
  }
  if (!rrule) return undefined;
  if (hasRepeat) throw new InvalidAutomationRecurrenceError("Use either a recurrence rule or a repeat setting, not both.");
  const rule = normalizeRecurrenceRule(rrule, createdAt);
  const ended = rest.endAt !== undefined && rule.nextRunAt > rest.endAt;
  return {
    params: { ...rest, rrule: rule.normalized, cronExpr: "", recurring: true, maxRuns: undefined },
    options: { nextRunAt: ended ? null : rule.nextRunAt, ...(ended ? { lifecycleStatus: "completed" as const } : {}) },
  };
}
