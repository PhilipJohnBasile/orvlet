// Grounding of the model-written insights section (specs/task-history-insights.md, "Grounding"): an
// observation or suggestion that contradicts the recorded facts is dropped, as Second look drops a
// note that contradicts its turn. Only claims that can be checked against the report are checked:
// numbers, weekdays and hours of the day.
import type { InsightsObservations, InsightsReport } from "./taskHistoryInsights.js";

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const SUPERLATIVE = /\b(?:most|busiest|peak|highest|top)\b/iu;
const HOUR_MENTION = /(?<![\w.])(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)(?![\w])|(?<![\w.:])(\d{1,2}):(\d{2})(?![\d])/giu;
const NUMBER = /(?<![\w.])\d+(?:\.\d+)?/gu;

/** Every number the report states, with hours and whole-percent ratios derived from them. */
function allowedNumbers(report: InsightsReport): Set<number> {
  const values = new Set<number>([0]);
  const add = (value: number) => {
    if (!Number.isFinite(value)) return;
    values.add(value);
    values.add(Math.round(value));
    values.add(Math.round(value * 10) / 10);
  };
  const ratio = (part: number, whole: number) => {
    if (whole > 0) add(Math.round((part / whole) * 100));
  };
  add(report.tasksAnalysed);
  add(report.excluded.temporary);
  add(report.excluded.sensitive);
  add(report.projects.length);
  add(report.tools.length);
  add(report.commands.length);
  const totalMinutes = report.projects.reduce((sum, project) => sum + project.activeMinutes, 0);
  add(totalMinutes);
  add(totalMinutes / 60);
  for (const project of report.projects) {
    add(project.tasks);
    add(project.activeMinutes);
    add(project.activeMinutes / 60);
    ratio(project.tasks, report.tasksAnalysed);
    ratio(project.activeMinutes, totalMinutes);
  }
  for (const tool of report.tools) {
    add(tool.calls);
    add(tool.failures);
    ratio(tool.failures, tool.calls);
  }
  for (const command of report.commands) {
    add(command.runs);
    add(command.failures);
    ratio(command.failures, command.runs);
  }
  for (const failure of report.frequentFailures) add(failure.count);
  add(report.approvalFriction.denied);
  for (const tool of report.approvalFriction.byTool) add(tool.denied);
  for (const count of report.activeDays) add(count);
  for (const hours of report.activeHours) add(hours);
  if (report.window) {
    for (const time of [report.window.from, report.window.to]) {
      const date = new Date(time);
      add(date.getFullYear());
      add(date.getMonth() + 1);
      add(date.getDate());
    }
  }
  return values;
}

/** Why a sentence contradicts the report, or null when every checkable claim holds. */
export function contradictionOf(text: string, report: InsightsReport, allowed = allowedNumbers(report)): string | null {
  const lower = text.toLowerCase();
  const maxDay = Math.max(0, ...report.activeDays);
  const mentionedDays = WEEKDAYS.flatMap((name, day) => (new RegExp(`\\b${name}s?\\b`, "u").test(lower) ? [day] : []));
  for (const day of mentionedDays) {
    if ((report.activeDays[day] ?? 0) === 0) return `no task on ${WEEKDAYS[day]}`;
    if (SUPERLATIVE.test(lower) && mentionedDays.length === 1 && (report.activeDays[day] ?? 0) < maxDay) return `${WEEKDAYS[day]} is not the busiest day`;
  }
  let withoutHours = text;
  for (const match of text.matchAll(HOUR_MENTION)) {
    const twelve = match[1] !== undefined;
    let hour = Number(twelve ? match[1] : match[4]);
    const suffix = (match[3] ?? "").toLowerCase();
    if (twelve) {
      if (hour < 1 || hour > 12) return "an hour that does not exist";
      hour = (hour % 12) + (suffix.startsWith("p") ? 12 : 0);
    }
    if (hour > 23 || (report.activeHours[hour] ?? 0) === 0) return `no activity at hour ${hour}`;
    withoutHours = withoutHours.replace(match[0], " ");
  }
  for (const match of withoutHours.matchAll(NUMBER)) {
    if (!allowed.has(Number(match[0]))) return `the number ${match[0]} is not in the report`;
  }
  return null;
}

export interface GroundedInsightsObservations extends InsightsObservations {
  droppedClaims: number;
}

/** Keeps only the observations and suggestions that agree with the report. */
export function groundInsightsObservations(report: InsightsReport, observations: InsightsObservations): GroundedInsightsObservations {
  const allowed = allowedNumbers(report);
  const keptObservations = observations.observations.filter((text) => contradictionOf(text, report, allowed) === null);
  const keptSuggestions = observations.suggestions.filter((item) => contradictionOf(item.text, report, allowed) === null);
  return {
    observations: keptObservations,
    suggestions: keptSuggestions,
    droppedClaims:
      observations.observations.length - keptObservations.length + observations.suggestions.length - keptSuggestions.length,
  };
}
