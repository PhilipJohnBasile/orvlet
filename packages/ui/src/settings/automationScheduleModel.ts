// Pure helpers of the scheduled task details page (ledger rows 1781, 1905, 1908, 1911;
// specs/scheduled-tasks.md): the recurrence rule draft and its preview, the reason a run was skipped,
// per-project results, and what the history's bulk actions will do.
import {
  isFinishedAutomationRun,
  isUnreadAutomationRun,
  nextRRuleOccurrences,
  parseAutomationRRule,
  type OrvletAutomation,
  type OrvletAutomationRun,
  type OrvletAutomationRunProject,
} from "@orvlet/shared";

export interface AutomationRRuleDraftState {
  /** An English problem to show under the field, or null when the rule is fine (or empty before first use). */
  problem: string | null;
  /** The text that will be stored, when the rule is valid. */
  normalized: string | null;
  /** The next run times of the rule (epoch ms); these are the times the scheduler will use. */
  preview: number[];
}

/** The state of the recurrence rule field: validation and the next `count` run times after `now`. */
export function automationRRuleDraftState(text: string, now: number, count = 5): AutomationRRuleDraftState {
  if (!text.trim()) return { problem: "Enter a recurrence rule such as FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9.", normalized: null, preview: [] };
  const parsed = parseAutomationRRule(text, now);
  if (!parsed.ok) return { problem: parsed.error, normalized: null, preview: [] };
  const preview = nextRRuleOccurrences(parsed.rule, now, count);
  if (preview.length === 0) {
    return { problem: "This rule has no upcoming run: check COUNT, UNTIL and the dates it names.", normalized: null, preview: [] };
  }
  return { problem: null, normalized: parsed.normalized, preview };
}

/** The rule text shown in the editor: the stored text, or an empty field. */
export function rruleDraftOf(automation: Pick<OrvletAutomation, "rrule"> | null | undefined): string {
  return automation?.rrule ?? "";
}

/** The label of a skipped run's reason (the stored reason already reads as a sentence). */
export function skippedRunReasonLabel(run: Pick<OrvletAutomationRun, "dispatchStatus" | "skipKind" | "error">): string | null {
  if (run.dispatchStatus !== "skipped") return null;
  switch (run.skipKind) {
    case "previous-run-going":
      return run.error || "Skipped: the previous run is still going";
    case "concurrency-limit":
      return run.error || "Skipped: too many scheduled runs were already going";
    case "remote":
      return run.error || "Missed: the remote host was not connected";
    case "expired":
      return run.error || "Missed more than seven days ago: not caught up";
    default:
      return run.error || "Missed: this Mac was asleep or Orvlet was closed";
  }
}

export type RunProjectResultKind = "waiting" | "running" | "succeeded" | "failed" | "stopped" | "not-started";

/** One project's line in a multi-project run: its name, the result and the session to open. */
export interface RunProjectLine {
  projectKey: string;
  label: string;
  workspacePath: string;
  workspaceIdentity?: string;
  kind: RunProjectResultKind;
  error?: string;
  sessionId?: string;
}

function lastSegment(path: string): string {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path;
}

export function runProjectResultKind(project: Pick<OrvletAutomationRunProject, "outcome">): RunProjectResultKind {
  switch (project.outcome) {
    case "running":
      return "running";
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "failed_to_dispatch":
      return "not-started";
    default:
      return "waiting";
  }
}

/** The per-project result lines of a run; empty for a task that runs in one project only. */
export function runProjectLines(run: Pick<OrvletAutomationRun, "projects">): RunProjectLine[] {
  return (run.projects ?? []).map((project) => ({
    projectKey: project.projectKey,
    label: `${lastSegment(project.workspacePath) || project.projectKey}${project.workspaceIdentity ? " (remote)" : ""}`,
    workspacePath: project.workspacePath,
    ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
    kind: runProjectResultKind(project),
    ...(project.error ? { error: project.error } : {}),
    ...(project.sessionId ? { sessionId: project.sessionId } : {}),
  }));
}

export interface RunHistoryView {
  /** The runs to list: archived ones only while "Show archived" is on. */
  visible: OrvletAutomationRun[];
  /** Finished, unarchived runs not marked read yet: what Mark all as read changes. */
  unread: number;
  /** Finished runs not archived: what Archive all changes. */
  eligibleToArchive: number;
  archived: number;
}

export function buildRunHistoryView(runs: readonly OrvletAutomationRun[], showArchived: boolean): RunHistoryView {
  return {
    visible: runs.filter((run) => showArchived || run.archivedAt === undefined),
    unread: runs.filter(isUnreadAutomationRun).length,
    eligibleToArchive: runs.filter((run) => run.archivedAt === undefined && isFinishedAutomationRun(run)).length,
    archived: runs.filter((run) => run.archivedAt !== undefined).length,
  };
}

/** What the schedule field of a stored task is: cron/repeat, a recurrence rule, or manual only. */
export function scheduleKindOf(automation: Pick<OrvletAutomation, "rrule" | "manualOnly" | "eventTrigger">): "schedule" | "rrule" | "manual" | "event" {
  if (automation.eventTrigger) return "event";
  if (automation.manualOnly) return "manual";
  if (automation.rrule) return "rrule";
  return "schedule";
}
