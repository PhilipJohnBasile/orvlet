// Workflow and outcome analysis of the local task event archive (specs/local-task-event-archive.md,
// "Outcome report"; parity row 1510). Pure functions over archived events: no prompt, response or
// tool argument exists in the archive, so the classification uses only tool names, mode, runner,
// reasoning level, counts and durations. Every figure names its period, denominator and the events
// it came from; rates carry 95% Wilson intervals; nothing estimates time saved unless the user
// supplied a manual baseline, and then it is labelled an estimate.
import type { TaskEvent, TaskOutcomeKind } from "./task-event-store.js";

export const WORKFLOWS = ["code-change", "research", "command", "review", "conversation", "external-agent"] as const;
export type Workflow = (typeof WORKFLOWS)[number];
export const EFFORTS = ["light", "moderate", "heavy"] as const;
export type Effort = (typeof EFFORTS)[number];
export const GROUP_BYS = ["workflow", "effort", "tool", "model", "none"] as const;
export type GroupBy = (typeof GROUP_BYS)[number];

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "ApplyPatch", "apply_patch", "NotebookEdit"]);
const WEB_TOOLS = new Set(["WebFetch", "WebSearch", "Browser", "browser", "BrowserUse"]);
const COMMAND_TOOLS = new Set(["Bash", "Shell", "shell", "RunCode", "Terminal"]);
const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "Search", "CodeSearch"]);

/** One task turn: its outcome event with any user correction applied. */
export interface TaskOutcome {
  turn: string;
  task: string;
  at: number;
  outcome: TaskOutcomeKind;
  /** The outcome as archived, when a correction changed it. */
  archivedOutcome?: TaskOutcomeKind;
  workflow: Workflow;
  /** Where the workflow came from: inferred from tool names and runner, or set by the user. */
  workflowSource: "inferred" | "user";
  effort: Effort;
  durationMs?: number;
  toolNames: string[];
  model?: string;
  errorCategory?: string;
  eventId: string;
}

/** Inferred only from archived labels; never from text. */
export function inferWorkflow(event: Pick<TaskEvent, "runner" | "toolNames" | "mode">): Workflow {
  if (event.runner === "external") return "external-agent";
  const tools = event.toolNames ?? [];
  if (tools.some((name) => EDIT_TOOLS.has(name))) return "code-change";
  if (tools.some((name) => WEB_TOOLS.has(name) || name.startsWith("mcp__browser"))) return "research";
  if (tools.some((name) => COMMAND_TOOLS.has(name))) return "command";
  if (event.mode === "plan" || tools.some((name) => READ_TOOLS.has(name))) return "review";
  return "conversation";
}

/** Effort from the selected reasoning level, tool calls and duration (all archived counts). */
export function inferEffort(event: Pick<TaskEvent, "reasoningLevel" | "toolCallCount" | "durationMs">): Effort {
  const level = (event.reasoningLevel ?? "").toLowerCase();
  const tools = event.toolCallCount ?? 0;
  const minutes = (event.durationMs ?? 0) / 60_000;
  if (level === "high" || level === "xhigh" || level === "max" || tools >= 20 || minutes >= 10) return "heavy";
  if (level === "medium" || tools >= 5 || minutes >= 2) return "moderate";
  return "light";
}

export interface OutcomeCorrection {
  /** The event id of the outcome being corrected. */
  eventId: string;
  outcome?: TaskOutcomeKind;
  workflow?: Workflow;
  at: string;
}

export function taskOutcomes(events: readonly TaskEvent[], corrections: readonly OutcomeCorrection[] = []): TaskOutcome[] {
  const latest = new Map<string, OutcomeCorrection>();
  for (const correction of corrections) {
    const merged = { ...latest.get(correction.eventId), ...correction };
    latest.set(correction.eventId, merged);
  }
  const outcomes: TaskOutcome[] = [];
  for (const event of events) {
    if (event.kind === "started") continue;
    const correction = latest.get(event.id);
    const outcome = correction?.outcome ?? event.kind;
    outcomes.push({
      turn: event.turn,
      task: event.task,
      at: Date.parse(event.at),
      outcome,
      ...(outcome !== event.kind ? { archivedOutcome: event.kind } : {}),
      workflow: correction?.workflow ?? inferWorkflow(event),
      workflowSource: correction?.workflow ? "user" : "inferred",
      effort: inferEffort(event),
      ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
      toolNames: event.toolNames ?? [],
      ...(event.modelId ? { model: event.providerId && !event.modelId.startsWith(`${event.providerId}/`) ? `${event.providerId}/${event.modelId}` : event.modelId } : {}),
      ...(event.errorCategory ? { errorCategory: event.errorCategory } : {}),
      eventId: event.id,
    });
  }
  return outcomes;
}

/** 95% Wilson score interval for `successes` of `total`; null when there is no denominator. */
export function wilsonInterval(successes: number, total: number): { low: number; high: number } | null {
  if (total <= 0) return null;
  const z = 1.959963984540054;
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const center = (p + (z * z) / (2 * total)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denominator;
  return { low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

export interface Period {
  from: number;
  to: number;
}

export interface GroupFigures {
  /** Task turns with an outcome in the period: the denominator of every rate. */
  tasks: number;
  completed: number;
  failed: number;
  cancelled: number;
  completionRate: number | null;
  completionInterval: { low: number; high: number } | null;
  /** Failed or cancelled turns (adverse outcomes), and outcomes the user corrected. */
  adverse: number;
  corrected: number;
  medianDurationMs: number | null;
  /** The archived event ids behind these figures (source provenance). */
  eventIds: string[];
  errorCategories: Record<string, number>;
}

export interface GroupComparison {
  key: string;
  current: GroupFigures;
  baseline: GroupFigures | null;
  /** Current minus baseline completion rate, with a 95% interval (Newcombe hybrid score). */
  completionRateChange: { value: number; low: number; high: number } | null;
  medianDurationChangeMs: number | null;
  /** Only when the user supplied minutes per task without Orvlet; always an estimate. */
  estimatedMinutesSaved?: { value: number; label: string };
  note?: string;
}

export interface OutcomeReport {
  period: { from: string; to: string };
  baseline: { from: string; to: string } | null;
  groupBy: GroupBy;
  groups: GroupComparison[];
  totals: { current: GroupFigures; baseline: GroupFigures | null };
  method: string[];
}

function figures(outcomes: readonly TaskOutcome[]): GroupFigures {
  const completed = outcomes.filter((outcome) => outcome.outcome === "completed").length;
  const failed = outcomes.filter((outcome) => outcome.outcome === "failed").length;
  const cancelled = outcomes.filter((outcome) => outcome.outcome === "cancelled").length;
  const errorCategories: Record<string, number> = {};
  for (const outcome of outcomes) {
    if (outcome.outcome === "failed" && outcome.errorCategory) errorCategories[outcome.errorCategory] = (errorCategories[outcome.errorCategory] ?? 0) + 1;
  }
  return {
    tasks: outcomes.length,
    completed,
    failed,
    cancelled,
    completionRate: outcomes.length === 0 ? null : completed / outcomes.length,
    completionInterval: wilsonInterval(completed, outcomes.length),
    adverse: failed + cancelled,
    corrected: outcomes.filter((outcome) => outcome.archivedOutcome !== undefined || outcome.workflowSource === "user").length,
    medianDurationMs: median(outcomes.map((outcome) => outcome.durationMs).filter((value): value is number => value !== undefined)),
    eventIds: outcomes.map((outcome) => outcome.eventId),
    errorCategories,
  };
}

/** Newcombe's hybrid score interval for a difference of two proportions (method 10). */
export function differenceInterval(current: GroupFigures, baseline: GroupFigures): { value: number; low: number; high: number } | null {
  if (!current.completionInterval || !baseline.completionInterval || current.completionRate === null || baseline.completionRate === null) return null;
  const p1 = current.completionRate;
  const p2 = baseline.completionRate;
  const { low: l1, high: u1 } = current.completionInterval;
  const { low: l2, high: u2 } = baseline.completionInterval;
  const value = p1 - p2;
  return {
    value,
    low: value - Math.sqrt((p1 - l1) ** 2 + (u2 - p2) ** 2),
    high: value + Math.sqrt((u1 - p1) ** 2 + (p2 - l2) ** 2),
  };
}

function keysOf(outcome: TaskOutcome, groupBy: GroupBy): string[] {
  switch (groupBy) {
    case "workflow":
      return [outcome.workflow];
    case "effort":
      return [outcome.effort];
    case "tool":
      return outcome.toolNames.length > 0 ? outcome.toolNames : ["(no tools)"];
    case "model":
      return [outcome.model ?? "(unknown model)"];
    case "none":
      return ["all"];
  }
}

function within(outcome: TaskOutcome, period: Period): boolean {
  return outcome.at >= period.from && outcome.at < period.to;
}

/** Below this many tasks in either period a comparison is reported but marked as too small to read. */
export const SMALL_SAMPLE = 10;

export function buildOutcomeReport(input: {
  outcomes: readonly TaskOutcome[];
  period: Period;
  baseline?: Period;
  groupBy: GroupBy;
  /** Minutes the user says such a task took without Orvlet (manual baseline for an estimate). */
  manualMinutesPerTask?: number;
}): OutcomeReport {
  const current = input.outcomes.filter((outcome) => within(outcome, input.period));
  const baseline = input.baseline ? input.outcomes.filter((outcome) => within(outcome, input.baseline!)) : null;
  const keys = new Set<string>();
  for (const outcome of [...current, ...(baseline ?? [])]) for (const key of keysOf(outcome, input.groupBy)) keys.add(key);
  const groups: GroupComparison[] = [...keys].sort().map((key) => {
    const currentFigures = figures(current.filter((outcome) => keysOf(outcome, input.groupBy).includes(key)));
    const baselineFigures = baseline ? figures(baseline.filter((outcome) => keysOf(outcome, input.groupBy).includes(key))) : null;
    const comparison: GroupComparison = {
      key,
      current: currentFigures,
      baseline: baselineFigures,
      completionRateChange: baselineFigures ? differenceInterval(currentFigures, baselineFigures) : null,
      medianDurationChangeMs:
        baselineFigures && currentFigures.medianDurationMs !== null && baselineFigures.medianDurationMs !== null
          ? currentFigures.medianDurationMs - baselineFigures.medianDurationMs
          : null,
    };
    if (input.manualMinutesPerTask !== undefined && currentFigures.medianDurationMs !== null) {
      const perTask = input.manualMinutesPerTask - currentFigures.medianDurationMs / 60_000;
      comparison.estimatedMinutesSaved = {
        value: Math.round(perTask * currentFigures.completed * 10) / 10,
        label: `Estimate: your stated ${input.manualMinutesPerTask} minutes per task minus the median agent duration, times ${currentFigures.completed} completed tasks. Review time, rework and failed or cancelled tasks are not included; this is not a measurement.`,
      };
    }
    if (baselineFigures && (currentFigures.tasks < SMALL_SAMPLE || baselineFigures.tasks < SMALL_SAMPLE)) {
      comparison.note = `Fewer than ${SMALL_SAMPLE} tasks in a period: the interval is wide and the change is not reliable.`;
    }
    return comparison;
  });
  return {
    period: { from: new Date(input.period.from).toISOString(), to: new Date(input.period.to).toISOString() },
    baseline: input.baseline ? { from: new Date(input.baseline.from).toISOString(), to: new Date(input.baseline.to).toISOString() } : null,
    groupBy: input.groupBy,
    groups,
    totals: { current: figures(current), baseline: baseline ? figures(baseline) : null },
    method: [
      "Source: archived task outcome events on this Mac (local task event archive); each figure lists its event ids.",
      "Denominator: task turns with an archived outcome in the period; turns without an archived outcome are not counted.",
      "Completion rate interval: 95% Wilson score; change interval: Newcombe hybrid score.",
      "Workflow is inferred from tool names and runner only (or set by you with `task-events correct`); effort from reasoning level, tool calls and duration. No prompt, response or file content is read.",
      "Adverse outcomes: failed and cancelled turns. Corrected: outcomes or workflows you corrected.",
      "No time saved is inferred from the archive; an estimate appears only with --manual-minutes and is labelled as one.",
    ],
  };
}
