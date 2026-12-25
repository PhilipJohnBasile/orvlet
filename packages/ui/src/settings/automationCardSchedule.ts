import {
  describeAutomationEventTrigger,
  type OrvletAutomationEventTrigger,
  type OrvletAutomationScheduleRule,
} from "@orvlet/shared";
import {
  describeCron,
  describeCronBuilder,
  type CronBuilderState,
  type IntlLike,
} from "@/settings/automationFormat.js";

function scheduleRuleToBuilder(rule: OrvletAutomationScheduleRule): CronBuilderState {
  return {
    frequency: "custom",
    hour: rule.hour,
    minute: rule.minute,
    weekdays: rule.weekdays ?? [1],
    dayOfMonth: rule.monthDays?.[0] ?? 1,
    rawExpr: "",
    customInterval: rule.interval,
    customUnit: rule.unit,
    customWeekdays: rule.weekdays ?? [1],
    customMonthDays: rule.monthDays ?? [1],
    customMonth: rule.months?.[0] ?? new Date(rule.anchorAt).getMonth() + 1,
    customMonthlyMode: rule.monthlyMode ?? "date",
  };
}

/** The card line of a recurrence rule: its RRULE part, e.g. "FREQ=WEEKLY;BYDAY=MO". */
export function describeRecurrenceRule(rrule: string): string {
  const line = rrule.split(/\r?\n/u).find((entry) => entry.toUpperCase().startsWith("RRULE:")) ?? rrule;
  return `Rule: ${line.replace(/^RRULE:/iu, "").trim()}`;
}

/** The card shows the priority scheduleRule; for legacy data incompatible with cron rules, create a summary. */
export function describeAutomationCardSchedule(
  automation: {
    cronExpr: string;
    scheduleRule?: OrvletAutomationScheduleRule;
    recurring?: boolean;
    maxRuns?: number;
    eventTrigger?: OrvletAutomationEventTrigger;
    /** RFC 5545 recurrence rule (ledger row 1905). */
    rrule?: string;
    /** Run now only (ledger row 1781). */
    manualOnly?: true;
  },
  intl: IntlLike,
): string {
  if (automation.manualOnly) return "Run now only";
  if (automation.rrule) return describeRecurrenceRule(automation.rrule);
  // An event trigger replaces the schedule (specs/automation-triggers.md "Interface").
  if (automation.eventTrigger) return describeAutomationEventTrigger(automation.eventTrigger);
  // The relative time of one-time tasks (such as "4 minutes later") is kept as a minute-level scheduleRule for compatibility,
  // describeCronBuilder would misinterpret it as "every 4 ...", while a one-time task runs once and ends, with no frequency,
  // and stays consistent with one-time tasks that use a fixed calendar cron; both are displayed uniformly as "adjusted", with the real time carried by the "Next Run" field.
  if (automation.recurring === false && (automation.maxRuns ?? 1) <= 1) {
    return intl.formatMessage({ id: "automations.frequency.custom" });
  }
  // For compatibility, cron expressions with long month intervals are treated as a monthly candidate; otherwise the parsed cron would misrepresent "every 30th of the month" as "monthly".
  if (automation.scheduleRule) {
    return describeCronBuilder(scheduleRuleToBuilder(automation.scheduleRule), intl);
  }
  return describeCron(automation.cronExpr, intl);
}
