import type { OrvletTaskMode } from "./orvlet-task-types-core.js";
import type { ModelSelection } from "./model-selection.js";
import type {
  OrvletAutomationEventActivity,
  OrvletAutomationEventTrigger,
  OrvletAutomationEventTriggerKind,
} from "./automation-event-trigger.js";

// ---- Fields of the timely task (automation) type ----
// automation / automation_runs live in tasks-index.sqlite.
// This is a camelCase field reused across services / cli / desktop / ui; the SQLite name is snake_case.

/** The per-local-task index retains the total number of scheduled tasks; all lifecycle states are counted. */
export const AUTOMATION_CREATE_LIMIT = 20;
export const AUTOMATION_CREATE_LIMIT_ERROR_CODE = "AUTOMATION_CREATE_LIMIT_REACHED";

export function isAutomationCreateLimitError(error: unknown): boolean {
  const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return message.includes(AUTOMATION_CREATE_LIMIT_ERROR_CODE);
}

/** The full automation lifecycle. */
export type OrvletAutomationLifecycleStatus = "active" | "completed" | "failed" | "paused";

/** Current state of a single automation (for UI / diagnostics). */
export type OrvletAutomationDispatchStatus =
  | "idle"
  | "claimed"
  | "dispatched"
  | "failed_to_dispatch";

/** Workspace location; currently local-only, with remote reserved. */
export type OrvletAutomationLocationKind = "local" | "remote";

/** Source of a run: the schedule, Run now, or an event (specs/automation-triggers.md). */
export type OrvletAutomationTrigger = "schedule" | "manual" | OrvletAutomationEventTriggerKind;

/** Manual and event runs are immediate runs: they never move the schedule and hold a manual claim. */
export function isImmediateAutomationTrigger(trigger: OrvletAutomationTrigger): boolean {
  return trigger !== "schedule";
}

/** Custom repeat rule; cronExpr is retained for compatible display, while editing is driven by this field. */
export interface OrvletAutomationScheduleRule {
  unit: "minute" | "hourly" | "daily" | "weekly" | "monthly" | "yearly";
  interval: number;
  hour: number;
  minute: number;
  anchorAt: number;
  weekdays?: number[];
  monthDays?: number[];
  /** For yearly and monthly use: 1-12 represents the month; if missing, returns the month of anchorAt, compatible with older records that lack this field. */
  months?: number[];
  monthlyMode?: "date" | "weekday";
}

/**
 * Session-side interval/cycle carrier's unit and value; used with scheduleRule.unit, but the carrier is controlled
 * (the model cannot write a complete scheduleRule); at the service layer it becomes the authoritative scheduleRule.
 */
export type OrvletAutomationIntervalUnit = OrvletAutomationScheduleRule["unit"];

/** Result of a single scheduled run (scheduler-authoritative, driving re-check). skipped = missed window. */
export type OrvletAutomationRunDispatchStatus =
  | "claimed"
  | "dispatched"
  | "failed_to_dispatch"
  | "skipped";

/** Result of the session operation produced by a single run (used only for display by the session runtime). */
export type OrvletAutomationRunOutcome = "running" | "succeeded" | "failed" | "stopped";

/**
 * Budget of one automation run (specs/model-cost-and-budgets.md "Automation budget"): the run
 * stops once it used this many tokens or cost this many US dollars. Both are optional.
 */
export interface OrvletAutomationRunBudget {
  tokenBudget?: number;
  costBudgetUsd?: number;
}

/**
 * What happens when a scheduled occurrence was missed because this Mac was asleep, Orvlet was closed
 * or a remote host was not connected (specs/scheduled-tasks.md "Missed runs and the catch-up policy").
 * Absent means `run-once`.
 */
export type OrvletAutomationCatchUpPolicy = "run-once" | "skip" | "ask";

export const AUTOMATION_CATCH_UP_POLICIES: readonly OrvletAutomationCatchUpPolicy[] = ["run-once", "skip", "ask"];

export function isAutomationCatchUpPolicy(value: unknown): value is OrvletAutomationCatchUpPolicy {
  return typeof value === "string" && (AUTOMATION_CATCH_UP_POLICIES as readonly string[]).includes(value);
}

/** Reasons stored on a skipped (missed) run. */
export const AUTOMATION_MISSED_ASLEEP_REASON = "Missed: this Mac was asleep or Orvlet was closed";
export const AUTOMATION_MISSED_REMOTE_REASON = "Missed: the remote host was not connected";
/** `run-once`: even the most recent missed occurrence is older than the catch-up window. */
export const AUTOMATION_MISSED_EXPIRED_REASON = "Missed more than seven days ago: not caught up";

/** A scheduled time passed while the task's previous run was still going (ledger row 1781). */
export const AUTOMATION_PREVIOUS_RUN_STILL_GOING_REASON = "Skipped: the previous run is still going";
/** Too many scheduled runs were going at once (ledger row 1781). */
export const AUTOMATION_CONCURRENCY_LIMIT_REASON =
  "Skipped: too many scheduled runs were already going (limit 3 at a time)";
/** Most scheduled runs that may be going at once; a due task beyond it is skipped with a reason. */
export const AUTOMATION_MAX_CONCURRENT_RUNS = 3;

/** Why a scheduled occurrence did not run, stored on the skipped run (ledger row 1781). */
export type OrvletAutomationSkipKind =
  | "asleep"
  | "remote"
  | "expired"
  | "previous-run-going"
  | "concurrency-limit";

/** The most projects one standalone scheduled task may target (ledger row 1908), the first one included. */
export const AUTOMATION_MAX_PROJECTS = 8;

/** One more project a standalone scheduled task runs in (ledger row 1908). */
export interface OrvletAutomationProjectTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** What one project's run of a multi-project task did (ledger row 1908). */
export interface OrvletAutomationRunProject {
  /** `workspaceIdentity?.trim() || workspacePath`. */
  projectKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId?: string;
  /** Absent while the project's task was not started yet. */
  outcome?: OrvletAutomationRunOutcome | "failed_to_dispatch";
  error?: string;
  updatedAt: number;
}

/** The workspace key of one project target (the identity wins, a path alone is not one). */
export function automationProjectKey(target: OrvletAutomationProjectTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

/** Every project a task runs in, the task's own workspace first. */
export function automationProjects(
  automation: Pick<OrvletAutomation, "workspacePath" | "workspaceIdentity" | "extraProjects">,
): OrvletAutomationProjectTarget[] {
  const primary: OrvletAutomationProjectTarget = {
    workspacePath: automation.workspacePath,
    ...(automation.workspaceIdentity ? { workspaceIdentity: automation.workspaceIdentity } : {}),
  };
  const seen = new Set([automationProjectKey(primary)]);
  const out = [primary];
  for (const target of automation.extraProjects ?? []) {
    const key = automationProjectKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}

/** Error recorded when an automation with an unreadable stored budget is due; it is not run. */
export const AUTOMATION_BUDGET_UNREADABLE_ERROR =
  "Not run: this automation's budget per run could not be read, so it was not run without it. Set the budget again in the automation's editor, then turn the automation back on.";

/** Condition for defining a scheduled task. */
export interface OrvletAutomation {
  contextMode?: AutomationContextMode;
  /** Repository-issued fence for first-task binding. */
  contextRevision?: string;
  automationId: string;
  title: string;
  /** 5-field cron, local time zone. */
  cronExpr: string;
  prompt: string;
  outputSchema?: Record<string, unknown>;
  /** Optional model selection override; inherits workspace defaults if omitted. */
  modelSelection?: ModelSelection;
  /** Reasoning effort from the stored model selection, when one was set. */
  reasoningEffort?: string;
  /** Task execution mode passed to createTask; inherits workspace defaults if omitted. */
  mode?: OrvletTaskMode;
  /** workspaceIdentity?.trim() || workspacePath */
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Cron automation created in session is linked to current task; subsequent triggers reuse this task instead of creating a new session. */
  targetTaskId?: string;
  /** Back-link to the previous target thread when moved (specs/composer-and-thread-ergonomics.md). */
  previousTargetTaskId?: string;
  /** Epoch milliseconds when the target thread was last moved. */
  targetTaskMovedAt?: number;
  locationKind: OrvletAutomationLocationKind;
  /** true=unlimited recurring runs; false=limited run count (see maxRuns). */
  recurring: boolean;
  maxRuns?: number;
  /** End timestamp for recurring schedule (epoch milliseconds). */
  endAt?: number;
  scheduleRule?: OrvletAutomationScheduleRule;
  /** Read-only schedule of the session source has been deleted and reset by the user in the management page display. */
  scheduleEditedByUser?: boolean;
  /** Per-run budget; absent means unlimited. */
  budget?: OrvletAutomationRunBudget;
  /**
   * True when a stored budget exists but cannot be read. Such an automation never runs (fail closed)
   * until the user sets its budget again (specs/model-cost-and-budgets.md "Automation budget").
   */
  budgetUnreadable?: true;
  /** Event trigger; when set the automation has no schedule (specs/automation-triggers.md). */
  eventTrigger?: OrvletAutomationEventTrigger;
  /** Comment-command triggers: the comments picked up recently, newest first ("Picked up"). */
  eventActivity?: OrvletAutomationEventActivity[];
  webhookDeliveries?: import("./automation-event-state.js").WebhookDelivery[];
  /** Missed-run behaviour; absent means `run-once` (specs/scheduled-tasks.md). */
  catchUpPolicy?: OrvletAutomationCatchUpPolicy;
  /**
   * Main-agent profile every run's new task is created with (specs/dots.md, specs/agent-profiles.md),
   * for example `dot-research`. Set only at creation by a Host service; never changed by an update.
   */
  agentProfile?: string;
  /**
   * Where every run executes: absent is this Mac's Local Host; a runner target starts one bounded
   * runner task on a user-owned runner (specs/runner-scheduled-automations-row1361.md). Set only at
   * creation; kept by every update. `"unreadable"` never runs.
   */
  executionTarget?: import("./automation-runner-target.js").AutomationExecutionTarget | "unreadable";
  /**
   * An idle-time task (specs/idle-time-tasks.md): a one-shot run that starts only when this Mac has
   * spare capacity. Set only at creation; `"unreadable"` never starts.
   */
  idleConditions?: import("./idle-time-tasks.js").IdleTaskConditions | "unreadable";
  /** Why the idle-time task is waiting now (the Host's last admission check); cleared on dispatch. */
  idleWaitReason?: string;
  /** Set by the `ask` policy: the missed occurrence the user has not decided about yet. */
  missedRunAt?: number;
  /**
   * An RFC 5545 recurrence rule (`DTSTART:` and `RRULE:` lines, local time) instead of cron or a
   * custom repeat; `nextRunAt` follows it (ledger row 1905, specs/scheduled-tasks.md).
   */
  rrule?: string;
  /** Projects this standalone task also runs in, beside its own workspace (ledger row 1908). */
  extraProjects?: OrvletAutomationProjectTarget[];
  /** True: the task has no schedule and runs only from Run now (ledger row 1781, "Manual trigger"). */
  manualOnly?: true;
  /** Optional base branch: each run starts in a worktree made from it (specs/scheduled-tasks.md, "Base branch"). */
  baseBranch?: string;
  /** The editable SKILL.md that holds the task's prompt (set when the file exists; ledger row 1781). */
  skillFilePath?: string;
  runCount: number;
  enabled: boolean;
  lifecycleStatus: OrvletAutomationLifecycleStatus;
  nextRunAt?: number;
  lastRunAt?: number;
  dispatchStatus: OrvletAutomationDispatchStatus;
  dispatchAttempts: number;
  retryAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

/** parseAutomationRunId The analysis results; scheduledAt only schedule Provoking the existence. */
export interface OrvletAutomationRunIdParts {
  automationId: string;
  trigger: OrvletAutomationTrigger;
  /** runId The time of the theory (the time of the Unix in a millisecond). */
  scheduledAt?: number;
  /** True for an event run; its control flow is the manual (immediate) one. */
  event?: boolean;
}

/**
 * runId The Contract (see OrvletAutomationRun.runId)the only analysis entrance; desktop host/scheduler and
 * CLI telemetry Not each by each in a string of characters. not matching the two formats of declaration entries are all returned null.
 */
export function parseAutomationRunId(runId: string): OrvletAutomationRunIdParts | null {
  const separatorIndex = runId.indexOf(":");
  if (separatorIndex <= 0) return null;
  const automationId = runId.slice(0, separatorIndex);
  const rest = runId.slice(separatorIndex + 1);
  if (rest.startsWith("manual:")) {
    return rest.length > "manual:".length ? { automationId, trigger: "manual" } : null;
  }
  if (rest.startsWith("event:")) {
    // Event runs: `<automationId>:event:<uuid>`; the concrete kind is stored on the run row.
    return rest.length > "event:".length ? { automationId, trigger: "manual", event: true } : null;
  }
  const scheduledAt = Number(rest);
  if (!Number.isSafeInteger(scheduledAt) || scheduledAt <= 0) return null;
  return { automationId, trigger: "schedule", scheduledAt };
}

/** A once triggered operation history / runId Waiting for the account. */
export interface OrvletAutomationRun {
  /** automationId:scheduledAt / automationId:manual:uuid */
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt?: number;
  trigger: OrvletAutomationTrigger;
  /** Select to turn Submission fixed; the same run The test is not read again Workspace The first choice. */
  modelSelection?: ModelSelection;
  /** Reasoning effort from this run's fixed model selection, when one was set. */
  reasoningEffort?: string;
  dispatchStatus: OrvletAutomationRunDispatchStatus;
  outcome?: OrvletAutomationRunOutcome;
  /** dispatched Successfully filled back, used for history jumping. */
  sessionId?: string;
  /** A runner run: the runner's identity, recorded before anything is sent. */
  runnerIdentity?: string;
  /** A runner run: the runner task that owns this run for good. */
  runnerTaskId?: string;
  /** A runner run the user asked to cancel. */
  cancelRequestedAt?: number;
  error?: string;
  /** Why a skipped run did not run (asleep, previous run still going, concurrency limit). */
  skipKind?: OrvletAutomationSkipKind;
  /** When the user marked the run read in the history (ledger row 1911); absent is unread. */
  readAt?: number;
  /** When the run was archived out of the history (ledger row 1911). */
  archivedAt?: number;
  /** One entry per project of a multi-project task (ledger row 1908). */
  projects?: OrvletAutomationRunProject[];
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * A run counts as finished when nothing is left to wait for: a skipped or failed-to-dispatch run,
 * or one whose task ended (succeeded, failed or stopped). Only finished runs can be marked read or
 * archived in bulk (ledger row 1911).
 */
export function isFinishedAutomationRun(run: Pick<OrvletAutomationRun, "dispatchStatus" | "outcome">): boolean {
  if (run.dispatchStatus === "skipped" || run.dispatchStatus === "failed_to_dispatch") return true;
  return run.dispatchStatus === "dispatched" && run.outcome !== undefined && run.outcome !== "running";
}

/** An unread run: finished and not yet marked read (ledger row 1911). */
export function isUnreadAutomationRun(run: Pick<OrvletAutomationRun, "dispatchStatus" | "outcome" | "readAt" | "archivedAt">): boolean {
  return run.readAt === undefined && run.archivedAt === undefined && isFinishedAutomationRun(run);
}

export type AutomationContextMode =
  | "new-task-every-run"
  | "one-continuing-task"
  | "fresh-provider-session-every-run-in-one-task";

/** create automation The entry ( workspace by the caller session Inject the above). */
export interface OrvletAutomationCreateParams {
  contextMode?: AutomationContextMode;
  title: string;
  cronExpr: string;
  /** Created only time use: by service layer based on real current time cronExpr, Not in a database. */
  relativeDelayMinutes?: number;
  prompt: string;
  outputSchema?: Record<string, unknown>;
  modelSelection?: ModelSelection;
  mode?: OrvletTaskMode;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Created by the current session runtime Injection, the model is uncontrollable. */
  targetTaskId?: string;
  /** RFC 5545 recurrence rule text instead of cron (ledger row 1905); `cronExpr` is then ignored (stored empty). */
  rrule?: string;
  /** More projects the standalone task runs in (ledger row 1908); not with a bound task. */
  extraProjects?: OrvletAutomationProjectTarget[];
  /** A task with no schedule that runs only from Run now (ledger row 1781). */
  manualOnly?: boolean;
  /** Optional base branch for each run's worktree (ledger row 3219). */
  baseBranch?: string;
  recurring: boolean;
  maxRuns?: number;
  endAt?: number;
  scheduleRule?: OrvletAutomationScheduleRule;
  /** Per-run budget; absent means unlimited. */
  budget?: OrvletAutomationRunBudget;
  /** Event trigger instead of a schedule; cronExpr is then ignored (stored empty). */
  eventTrigger?: OrvletAutomationEventTrigger;
  /** Missed-run behaviour; absent means `run-once`. */
  catchUpPolicy?: OrvletAutomationCatchUpPolicy;
  /**
   * Main-agent profile of every run's task (specs/dots.md). Host services only; the agent's
   * `automation/*` requests never carry it. Cannot be combined with `targetTaskId`.
   */
  agentProfile?: string;
  /** Runs on a user-owned runner (specs/runner-scheduled-automations-row1361.md); creation only. */
  executionTarget?: import("./automation-runner-target.js").AutomationExecutionTarget;
  /** An idle-time task (specs/idle-time-tasks.md); creation only, from the user's explicit choice. */
  idleConditions?: import("./idle-time-tasks.js").IdleTaskConditions;
  /**
   * Session Custom Repeat carrier. Every one N minutes/hours/days/Weekly/month/Annual submission intervalUnit + interval,
   * The real gap service The level becomes authority scheduleRule to carry; cronExpr Only legal compatibility.
   * and scheduleRule, relativeDelayMinutes and the opposite. undefined=not used carrier.
   */
  intervalUnit?: OrvletAutomationIntervalUnit;
  /** 1–200 The entire number of intervals must be intervalUnit The match. */
  interval?: number;
}

/** edit automation the variable field. */
export interface OrvletAutomationUpdateParams {
  contextMode?: AutomationContextMode;
  title?: string;
  cronExpr?: string;
  prompt?: string;
  /** Omit to preserve the stored schema, or pass null to clear it. */
  outputSchema?: Record<string, unknown> | null;
  /** undefined=not modified; null=Clean up and back Workspace The first choice. */
  modelSelection?: ModelSelection | null;
  /** undefined=not modified; null=Clean up and back workspace The default authorization model. */
  mode?: OrvletTaskMode | null;
  /** undefined=not modified; text=use this RFC 5545 rule (ledger row 1905); null=back to cron. */
  rrule?: string | null;
  /** undefined=not modified; null or [] = only the task's own workspace (ledger row 1908). */
  extraProjects?: OrvletAutomationProjectTarget[] | null;
  /** undefined=not modified; null or "" = no base branch (ledger row 3219). */
  baseBranch?: string | null;
  /** undefined=not modified; true = no schedule, Run now only; false = scheduled again (cronExpr or rrule needed). */
  manualOnly?: boolean;
  recurring?: boolean;
  /** undefined=Usually not modified; recurring=true Time field layers will automatically discharge the old upper limit; null Must be simultaneously recurring=true. */
  maxRuns?: number | null;
  /** undefined=not modified; null=Never to end. */
  endAt?: number | null;
  /** undefined=not modified; null=Restore to normal cron. */
  scheduleRule?: OrvletAutomationScheduleRule | null;
  /** undefined=not modified; null=no budget. */
  budget?: OrvletAutomationRunBudget | null;
  /** undefined=not modified; null=back to a schedule (cronExpr must then be valid). */
  eventTrigger?: OrvletAutomationEventTrigger | null;
  /** undefined=not modified. */
  catchUpPolicy?: OrvletAutomationCatchUpPolicy;
  /** null clears the "missed" notice (Dismiss); a value is never set by the editor. */
  missedRunAt?: null;
  /**
   * Session Custom Repeat carrier (same create Parties of submission intervalUnit + interval, service The Layer
   * Become an authority scheduleRule (anchorAt Replaced to the moment of this amendment). undefined=not modified.
   */
  intervalUnit?: OrvletAutomationIntervalUnit;
  /** 1–200 The entire number of intervals must be intervalUnit The match. */
  interval?: number;
  /** undefined=not modified; taskId=move scheduled task to this thread in the same workspace; null=detach to standalone. */
  targetTaskId?: string | null;
  /** Only written by the management page when the user actually modifies the layout; undefined=Keep the original source status. */
  scheduleEditedByUser?: boolean;
}

/** Why `text` is not an acceptable base branch, or null when it is (specs/scheduled-tasks.md, "Base branch"). */
export function baseBranchProblem(text: string): string | null {
  if (text.length < 1 || text.length > 200) return "The base branch must be 1 to 200 characters.";
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f~^:?*[\\]/u.test(text) || text.includes("..") || text.startsWith("-") || text.endsWith("/") || text.endsWith(".lock")) {
    return "That is not a valid branch name.";
  }
  return null;
}
