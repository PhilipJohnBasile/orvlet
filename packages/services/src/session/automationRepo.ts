import { automationTriggerForcesAskMode } from "@orvlet/shared/automation-event-trigger";
import { validateScheduledTaskTargetMove } from "@orvlet/shared/scheduled-task-move";
import { outputRequestProblem } from "@orvlet/shared/run-output";
import * as contextOperations from "./automationContextOperations.js";
import {
  isTasksStorageMigrated,
  isTasksStoragePrepared,
} from "#src/session/tasksDatabase/prepared.js";
/* eslint-disable max-lines -- automation Conservation of warehouses automations / automation_runs of sqlite schema,
   The moderators write and run the history, and then stabilize the responsibilities to read and write. */
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AUTOMATION_CREATE_LIMIT,
  AUTOMATION_CREATE_LIMIT_ERROR_CODE,
  AUTOMATION_MAX_PROJECTS,
  baseBranchProblem,
  isAutomationCatchUpPolicy,
  parseAutomationRRule,
  resolveWorkspaceKey,
  isRemoteWorkspaceIdentity,
  modelSelectionSchema,
  orvletTaskModeSchema,
  type OrvletAutomation,
  type OrvletAutomationCreateParams,
  type OrvletAutomationDispatchStatus,
  type OrvletAutomationLifecycleStatus,
  type ModelSelection,
  type OrvletAutomationProjectTarget,
  type OrvletAutomationRun,
  type OrvletAutomationRunProject,
  type OrvletAutomationSkipKind,
  type OrvletAutomationRunDispatchStatus,
  type OrvletAutomationRunOutcome,
  type OrvletAutomationRunBudget,
  type OrvletAutomationTrigger,
  type OrvletAutomationUpdateParams,
  type OrvletAutomationEventState,
  type OrvletAutomationEventTrigger,
  type OrvletAutomationEventTriggerKind,
  parseStoredAutomationEventState,
  consumeGitHubWebhookDelivery,
  parseStoredAutomationEventTrigger,
  readStoredAutomationEventActivity,
  readStoredWebhookDeliveries,
  automationExecutionTargetSchema,
  parseAutomationExecutionTarget,
  idleTaskConditionsSchema,
  isIdleTaskMode,
  parseIdleTaskConditions,
} from "@orvlet/shared";
import type { GitHubWebhookErrorOwner } from "#src/session/automationGitHubWebhookManager.js";
import { getTasksIndexDatabasePath } from "#src/paths.js";
import { runTasksDatabaseMigrations } from "#src/session/tasksDatabase/migrations.js";
import { assertValidCatchUpParams } from "#src/session/automationCatchUp.js";
import { DOT_RESEARCH_AGENT_PROFILE_ID, mainAgentProfileIdSchema } from "@orvlet/shared/agent-profiles";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

/** Failure to escape the constant amount. */
export const DISPATCH_RETRY_BASE_MS = 30_000;
export const DISPATCH_RETRY_CAP_MS = 15 * 60_000;
export const DISPATCH_MAX_ATTEMPTS = 5;
/** Recognition of overtime recovery: running=1 Over that length of time is still unfinished, considered as the holder has collapsed, allowing re-recognition. */
export const CLAIM_STALE_MS = 10 * 60_000;
/** A run still marked "running" after this long without an update is not counted as going (a crashed Host). */
export const GOING_RUN_STALE_MS = 24 * 60 * 60_000;

/** Create a total number above the product limit; error code will cross RPC to be kept message In the proof UI to identify. */
export class AutomationCreateLimitError extends Error {
  readonly code = AUTOMATION_CREATE_LIMIT_ERROR_CODE;

  constructor() {
    super(
      `[${AUTOMATION_CREATE_LIMIT_ERROR_CODE}] At most ${AUTOMATION_CREATE_LIMIT} automations may be retained. Delete an existing automation before creating another.`,
    );
    this.name = "AutomationCreateLimitError";
  }
}

interface AutomationRow {
  automation_id: string;
  title: string;
  cron_expr: string;
  prompt: string;
  output_schema: string | null;
  model: string | null;
  provider: string | null;
  mode: string | null;
  thought_level: string | null;
  model_selection: string | null;
  workspace_key: string;
  workspace_path: string;
  workspace_identity: string | null;
  target_task_id: string | null;
  previous_target_task_id?: string | null;
  target_task_moved_at?: number | null;
  context_mode?: string | null;
  context_revision?: string | null;
  location_kind: string;
  recurring: number;
  max_runs: number | null;
  end_at: number | null;
  schedule_rule: string | null;
  schedule_edited_by_user: number;
  /** JSON OrvletAutomationRunBudget (tasks migration 0005); null means unlimited. */
  run_budget?: string | null;
  /** JSON OrvletAutomationEventTrigger (tasks migration 0007); null means schedule/manual only. */
  event_trigger?: string | null;
  /** JSON OrvletAutomationEventState: last observed event signature. */
  event_state?: string | null;
  /** OrvletAutomationCatchUpPolicy (tasks migration 0009); null means run-once. */
  catch_up_policy?: string | null;
  /** The missed occurrence waiting for the user's decision (`ask` policy). */
  missed_run_at?: number | null;
  /** Main-agent profile of every run's task (tasks migration 0014, specs/dots.md). */
  agent_profile?: string | null;
  /** JSON AutomationExecutionTarget (tasks migration 0018); null means this Mac. */
  execution_target?: string | null;
  /** JSON IdleTaskConditions (tasks migration 0019, specs/idle-time-tasks.md); null: not an idle-time task. */
  idle_conditions?: string | null;
  /** Why the idle-time task waits now (same migration); null once dispatched. */
  idle_wait_reason?: string | null;
  /** RFC 5545 recurrence rule text (tasks migration 0020, ledger row 1905); null: cron or a custom repeat. */
  rrule?: string | null;
  /** JSON array of more project targets (migration 0020, ledger row 1908). */
  extra_projects?: string | null;
  /** 1: no schedule, Run now only (migration 0020, ledger row 1781). */
  manual_only?: number | null;
  base_branch?: string | null;
  run_count: number;
  scheduled_run_count: number;
  enabled: number;
  lifecycle_status: string;
  next_run_at: number | null;
  last_run_at: number | null;
  running: number;
  claimed_at: number | null;
  dispatch_status: string;
  dispatch_attempts: number;
  retry_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface AutomationRunRow {
  run_id: string;
  automation_id: string;
  workspace_key: string;
  scheduled_at: number | null;
  trigger: string;
  model_selection: string | null;
  dispatch_status: string;
  outcome: string | null;
  session_id: string | null;
  error: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
  /** Why a skipped run did not run (migration 0020). */
  skip_kind?: string | null;
  /** When the run was marked read / archived (migration 0020, ledger row 1911). */
  read_at?: number | null;
  archived_at?: number | null;
  /** Runner runs (tasks migration 0018). */
  runner_identity?: string | null;
  runner_task_id?: string | null;
  cancel_requested_at?: number | null;
}

interface ClaimedManualAutomationRun {
  automation: OrvletAutomation;
  run: OrvletAutomationRun;
}

function positiveBudgetNumber(value: unknown, integer: boolean): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return integer ? (Number.isSafeInteger(value) ? value : undefined) : value;
}

/** Only positive limits are kept; an empty budget is stored as null (unlimited). */
function normalizeAutomationRunBudget(
  budget: OrvletAutomationRunBudget | null | undefined,
): OrvletAutomationRunBudget | undefined {
  if (!budget) return undefined;
  const tokenBudget = positiveBudgetNumber(budget.tokenBudget, true);
  const costBudgetUsd = positiveBudgetNumber(budget.costBudgetUsd, false);
  if (tokenBudget === undefined && costBudgetUsd === undefined) return undefined;
  return {
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(costBudgetUsd === undefined ? {} : { costBudgetUsd }),
  };
}

function serializeAutomationRunBudget(
  budget: OrvletAutomationRunBudget | null | undefined,
): string | null {
  const normalized = normalizeAutomationRunBudget(budget);
  return normalized ? JSON.stringify(normalized) : null;
}

/**
 * A stored budget that cannot be read exactly (invalid JSON, not an object, or any present limit that is
 * not a positive number) is reported as unreadable instead of unlimited: the automation then never runs
 * without it (fail closed). The stored text itself is kept until the user sets the budget again.
 */
function readAutomationRunBudget(
  value: string | null | undefined,
): { budget?: OrvletAutomationRunBudget; budgetUnreadable?: true } {
  if (!value) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { budgetUnreadable: true };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { budgetUnreadable: true };
  const stored = parsed as Record<string, unknown>;
  const budget = normalizeAutomationRunBudget(stored as OrvletAutomationRunBudget);
  const presentLimits = (["tokenBudget", "costBudgetUsd"] as const).filter(
    (key) => stored[key] !== undefined && stored[key] !== null,
  );
  if (!budget || presentLimits.some((key) => budget[key] === undefined)) {
    return { budgetUnreadable: true };
  }
  return { budget };
}

function readAutomationEventTrigger(
  value: string | null | undefined,
): { eventTrigger?: OrvletAutomationEventTrigger } {
  const eventTrigger = parseStoredAutomationEventTrigger(value);
  return eventTrigger ? { eventTrigger } : {};
}

/** "Picked up" comments of a comment-command trigger (specs/automation-triggers.md). */
function readAutomationEventActivity(
  value: string | null | undefined,
): { eventActivity?: OrvletAutomation["eventActivity"]; webhookDeliveries?: OrvletAutomation["webhookDeliveries"] } {
  const activity = readStoredAutomationEventActivity(value);
  const deliveries = readStoredWebhookDeliveries(value);
  return { ...(activity.length > 0 ? { eventActivity: activity } : {}), ...(deliveries.length > 0 ? { webhookDeliveries: deliveries } : {}) };
}

function serializeAutomationEventTrigger(
  trigger: OrvletAutomationEventTrigger | null | undefined,
): string | null {
  return trigger ? JSON.stringify(trigger) : null;
}

function serializeScheduleOutputSchema(
  schema: OrvletAutomation["outputSchema"],
  prompt: string,
  runner: boolean,
): string | null {
  if (schema === undefined) return null;
  if (runner) throw new Error("Output schemas require an Orvlet task and cannot be used with runner commands.");
  const problem = outputRequestProblem(schema, prompt);
  if (problem) throw new Error(problem);
  return JSON.stringify(schema);
}

function rowToAutomation(row: AutomationRow): OrvletAutomation {
  const modelSelection = readAutomationModelSelection(row);
  const reasoningEffort = modelSelection?.options?.reasoningLevel;
  return {
    automationId: row.automation_id,
    title: row.title,
    cronExpr: row.cron_expr,
    prompt: row.prompt,
    ...(row.output_schema === null ? {} : { outputSchema: contextOperations.readScheduledOutputSchema(row.output_schema) }),
    ...(modelSelection ? { modelSelection } : {}),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    // The historical version had written a empty string mode, The old reading logic is directly converted into a quote, leading to
    // automation/list The entire group is scattered by a single dirty data when the protocol layer scattered. historical illegal values are not compatible.
    mode: normalizeAutomationMode(row.mode),
    workspaceKey: row.workspace_key,
    workspacePath: row.workspace_path,
    workspaceIdentity: row.workspace_identity ?? undefined,
    targetTaskId: row.target_task_id ?? undefined,
    ...(typeof row.previous_target_task_id === "string" && row.previous_target_task_id
      ? { previousTargetTaskId: row.previous_target_task_id }
      : {}),
    ...(typeof row.target_task_moved_at === "number"
      ? { targetTaskMovedAt: row.target_task_moved_at }
      : {}),
    contextMode: readContextMode(row),
    contextRevision: row.context_revision ?? undefined,
    locationKind: row.location_kind === "remote" ? "remote" : "local",
    recurring: row.recurring === 1,
    maxRuns: row.max_runs ?? undefined,
    endAt: row.end_at ?? undefined,
    scheduleRule: row.schedule_rule
      ? (JSON.parse(row.schedule_rule) as OrvletAutomation["scheduleRule"])
      : undefined,
    ...(row.schedule_edited_by_user === 1 ? { scheduleEditedByUser: true } : {}),
    ...readAutomationRunBudget(row.run_budget),
    ...readAutomationEventTrigger(row.event_trigger),
    ...readAutomationEventActivity(row.event_state),
    ...(isAutomationCatchUpPolicy(row.catch_up_policy) ? { catchUpPolicy: row.catch_up_policy } : {}),
    ...(typeof row.missed_run_at === "number" ? { missedRunAt: row.missed_run_at } : {}),
    ...(typeof row.agent_profile === "string" && row.agent_profile
      ? { agentProfile: row.agent_profile }
      : {}),
    ...(() => {
      const target = parseAutomationExecutionTarget(row.execution_target);
      return target ? { executionTarget: target } : {};
    })(),
    ...(() => {
      const idleConditions = parseIdleTaskConditions(row.idle_conditions);
      return idleConditions ? { idleConditions } : {};
    })(),
    ...(typeof row.idle_wait_reason === "string" && row.idle_wait_reason ? { idleWaitReason: row.idle_wait_reason } : {}),
    ...(typeof row.rrule === "string" && row.rrule ? { rrule: row.rrule } : {}),
    ...readExtraProjects(row.extra_projects),
    ...(row.manual_only === 1 ? { manualOnly: true as const } : {}),
    ...(row.base_branch ? { baseBranch: row.base_branch } : {}),
    runCount: row.run_count,
    enabled: row.enabled === 1,
    lifecycleStatus: row.lifecycle_status as OrvletAutomationLifecycleStatus,
    nextRunAt: row.next_run_at ?? undefined,
    lastRunAt: row.last_run_at ?? undefined,
    dispatchStatus: row.dispatch_status as OrvletAutomationDispatchStatus,
    dispatchAttempts: row.dispatch_attempts,
    retryAt: row.retry_at ?? undefined,
    lastError: row.last_error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** More project targets (ledger row 1908); an unreadable value is ignored rather than guessed. */
function readExtraProjects(value: string | null | undefined): { extraProjects?: OrvletAutomationProjectTarget[] } {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return {};
    const out: OrvletAutomationProjectTarget[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const { workspacePath, workspaceIdentity } = entry as Record<string, unknown>;
      if (typeof workspacePath !== "string" || !workspacePath) continue;
      out.push({
        workspacePath,
        ...(typeof workspaceIdentity === "string" && workspaceIdentity.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
      });
    }
    return out.length > 0 ? { extraProjects: out } : {};
  } catch {
    return {};
  }
}

function assertValidBaseBranch(
  branch: string | null | undefined,
  context: { targetTaskId?: string | null; hasRunnerTarget: boolean; isIdle: boolean },
): string | null {
  const text = branch?.trim();
  if (!text) return null;
  const problem = baseBranchProblem(text);
  if (problem) throw new Error(problem);
  if (context.targetTaskId) throw new Error("A scheduled task bound to an existing task keeps that task's folder, so it has no base branch.");
  if (context.hasRunnerTarget) throw new Error("A task that runs on a runner has no base branch.");
  if (context.isIdle) throw new Error("An idle-time task has no base branch.");
  return text;
}

function serializeExtraProjects(projects: OrvletAutomationProjectTarget[] | null | undefined): string | null {
  if (!projects || projects.length === 0) return null;
  return JSON.stringify(
    projects.map((target) => ({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity?.trim() ? { workspaceIdentity: target.workspaceIdentity.trim() } : {}),
    })),
  );
}

/** Refuses a project list the task cannot run in: too many, relative paths, a bound task, or a runner target. */
function assertValidExtraProjects(
  projects: OrvletAutomationProjectTarget[] | null | undefined,
  context: { targetTaskId?: string | null; hasRunnerTarget: boolean; hasAgentProfile: boolean; isIdle: boolean },
): void {
  if (!projects || projects.length === 0) return;
  if (projects.length + 1 > AUTOMATION_MAX_PROJECTS) {
    throw new Error(`A scheduled task can run in at most ${AUTOMATION_MAX_PROJECTS} projects.`);
  }
  if (context.targetTaskId) throw new Error("A scheduled task bound to an existing task runs in that task's project only.");
  if (context.hasRunnerTarget) throw new Error("A task that runs on a runner cannot run in several projects.");
  if (context.hasAgentProfile) throw new Error("A task with an agent profile cannot run in several projects.");
  if (context.isIdle) throw new Error("An idle-time task cannot run in several projects.");
  for (const target of projects) {
    if (typeof target.workspacePath !== "string" || !target.workspacePath.trim()) {
      throw new Error("Every project needs a folder path.");
    }
    if (!target.workspaceIdentity && !isAbsolute(target.workspacePath)) {
      throw new Error(`The project folder must be an absolute path: ${target.workspacePath}`);
    }
  }
}

function readAutomationModelSelection(row: AutomationRow): OrvletAutomation["modelSelection"] {
  // Old fields can only be independent importer; The new fields are damaged or clearly empty, the old choice cannot be revived.
  return readSerializedModelSelection(row.model_selection);
}

function serializeAutomationModelSelection(
  selection: OrvletAutomation["modelSelection"],
): string | null {
  if (!selection) return null;
  const options = selection.options;
  const parsed = modelSelectionSchema.parse({
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(options && Object.keys(options).length > 0 ? { options } : {}),
  });
  return JSON.stringify(parsed);
}

function normalizeAutomationMode(mode: string | null): OrvletAutomation["mode"] | undefined {
  const parsed = orvletTaskModeSchema.safeParse(mode);
  return parsed.success ? parsed.data : undefined;
}

function assertValidAutomationMode(mode: unknown): void {
  if (mode === undefined || mode === null) return;
  if (!orvletTaskModeSchema.safeParse(mode).success) {
    // Reading compatible history dirty data does not mean allowing you to continue writing dirty data; Repo It is surrounded RPC The last time of the lasting border.
    throw new Error(`Invalid automation mode: ${String(mode)}`);
  }
}

const SKIP_KINDS: readonly string[] = ["asleep", "remote", "expired", "previous-run-going", "concurrency-limit"];
function isAutomationSkipKind(value: unknown): value is OrvletAutomationSkipKind {
  return typeof value === "string" && SKIP_KINDS.includes(value);
}

function rowToRun(row: AutomationRunRow): OrvletAutomationRun {
  const modelSelection = readSerializedModelSelection(row.model_selection);
  const reasoningEffort = modelSelection?.options?.reasoningLevel;
  return {
    runId: row.run_id,
    automationId: row.automation_id,
    workspaceKey: row.workspace_key,
    scheduledAt: row.scheduled_at ?? undefined,
    trigger: row.trigger as OrvletAutomationTrigger,
    ...(modelSelection ? { modelSelection } : {}),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    dispatchStatus: row.dispatch_status as OrvletAutomationRunDispatchStatus,
    outcome: (row.outcome as OrvletAutomationRunOutcome | null) ?? undefined,
    sessionId: row.session_id ?? undefined,
    error: row.error ?? undefined,
    attempts: row.attempts,
    ...(isAutomationSkipKind(row.skip_kind) ? { skipKind: row.skip_kind } : {}),
    ...(typeof row.read_at === "number" ? { readAt: row.read_at } : {}),
    ...(typeof row.archived_at === "number" ? { archivedAt: row.archived_at } : {}),
    ...(row.runner_identity ? { runnerIdentity: row.runner_identity } : {}),
    ...(row.runner_task_id ? { runnerTaskId: row.runner_task_id } : {}),
    ...(typeof row.cancel_requested_at === "number" ? { cancelRequestedAt: row.cancel_requested_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readSerializedModelSelection(value: string | null): ModelSelection | undefined {
  if (!value) return undefined;
  try {
    const parsed = modelSelectionSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Validated persisted scheduling policy; legacy bindings retain their former delivery. */
const CONTEXT_MODES = ["new-task-every-run", "one-continuing-task", "fresh-provider-session-every-run-in-one-task"] as const;
function readContextMode(row: AutomationRow): NonNullable<OrvletAutomation["contextMode"]> {
  if (!row.context_mode) return row.target_task_id ? "one-continuing-task" : "new-task-every-run";
  if (!(CONTEXT_MODES as readonly string[]).includes(row.context_mode)) throw new Error("Invalid stored scheduled run context mode.");
  return row.context_mode as NonNullable<OrvletAutomation["contextMode"]>;
}
function assertContextMode(params: OrvletAutomationCreateParams): void {
  if (params.contextMode === undefined) return;
  if (!(CONTEXT_MODES as readonly string[]).includes(params.contextMode)) throw new Error("Invalid scheduled run context mode.");
  if (params.contextMode === "new-task-every-run") {
    if (params.targetTaskId) throw new Error("A bound task cannot create a new task every run.");
    return;
  }
  if (params.agentProfile || params.executionTarget || params.idleConditions || params.extraProjects?.length || automationTriggerForcesAskMode(params.eventTrigger?.kind)) {
    throw new Error("Stable scheduled run context requires one project without an agent profile, runner or idle-time conditions.");
  }
}

/**
 * An automation's agent profile (specs/dots.md) must be a known profile id, and a run with a
 * profile starts a new task: a bound task keeps the profile it was created with. The one exception
 * is a bot research follow-up (`dot-research` bound to a research run's own task, specs/dots.md
 * "Follow-ups in a research chat"); the Host verifies at dispatch that the task is a research run.
 */
function assertValidAutomationAgentProfile(params: OrvletAutomationCreateParams): void {
  if (params.agentProfile === undefined) return;
  if (!mainAgentProfileIdSchema.safeParse(params.agentProfile).success) {
    throw new Error(`Invalid automation agent profile: ${params.agentProfile}`);
  }
  if (params.targetTaskId && params.agentProfile !== DOT_RESEARCH_AGENT_PROFILE_ID) {
    throw new Error("An automation with an agent profile cannot be bound to an existing task.");
  }
  if (params.targetTaskId && params.recurring) throw new Error("A research follow-up runs only once.");
}

/**
 * A runner execution target (specs/runner-scheduled-automations-row1361.md) is validated at creation
 * and cannot be combined with a bound task, an agent profile or a remote workspace.
 */
function assertValidAutomationExecutionTarget(params: OrvletAutomationCreateParams): void {
  if (params.executionTarget === undefined) return;
  if (!automationExecutionTargetSchema.safeParse(params.executionTarget).success) throw new Error("Invalid automation runner target.");
  if (params.targetTaskId) throw new Error("An automation that runs on a runner cannot be bound to an existing task.");
  if (params.agentProfile) throw new Error("An automation that runs on a runner cannot use an agent profile.");
  if (params.workspaceIdentity?.trim() && isRemoteWorkspaceIdentity(params.workspaceIdentity.trim())) {
    throw new Error("An automation that runs on a runner needs a local project.");
  }
}

/**
 * An idle-time task (specs/idle-time-tasks.md) is a one-shot run in a new task of a local project,
 * in Plan or Ask before changes: nothing is approved on the user's behalf while nobody is present.
 */
function assertValidIdleTaskParams(params: OrvletAutomationCreateParams): void {
  if (params.idleConditions === undefined) return;
  if (!idleTaskConditionsSchema.safeParse(params.idleConditions).success) throw new Error("Invalid idle-time task conditions.");
  if (params.recurring || (params.maxRuns ?? 1) !== 1) throw new Error("An idle-time task runs only once.");
  if (params.targetTaskId) throw new Error("An idle-time task cannot be bound to an existing task.");
  if (params.agentProfile) throw new Error("An idle-time task cannot use an agent profile.");
  if (params.executionTarget) throw new Error("An idle-time task runs on this Mac.");
  if (params.eventTrigger) throw new Error("An idle-time task cannot have an event trigger.");
  if (params.workspaceIdentity?.trim() && isRemoteWorkspaceIdentity(params.workspaceIdentity.trim())) {
    throw new Error("An idle-time task needs a local project.");
  }
  if (!isIdleTaskMode(params.mode)) throw new Error("An idle-time task runs in Plan or Ask before changes.");
}

function assertIdleTaskUpdate(params: OrvletAutomationUpdateParams): void {
  const scheduleChanged = [
    params.cronExpr,
    params.recurring,
    params.maxRuns,
    params.endAt,
    params.scheduleRule,
    params.eventTrigger,
    params.catchUpPolicy,
  ].some((value) => value !== undefined);
  if (scheduleChanged) throw new Error("An idle-time task has no schedule to change.");
  if (params.mode !== undefined && !isIdleTaskMode(params.mode)) {
    throw new Error("An idle-time task runs in Plan or Ask before changes.");
  }
}

export function computeRetryAt(now: number, attempts: number): number {
  const backoff = Math.min(
    DISPATCH_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
    DISPATCH_RETRY_CAP_MS,
  );
  return now + backoff;
}

/**
 * automation Storage of storage: automations (Definition + The condition) and automation_runs (Running history + runId idempotency ledger),
 * and task index with the library tasks-index.sqlite (WAL, Multiple process security.
 *
 * The warehouse only makes storage and atomic state migration; cron Expression Analysis / next_run_at Calculation by the caller ( scheduler / of management)
 * using cron The warehouse is in, the warehouse does not notice cron the word.
 */
export class AutomationRepo {
  private db: DatabaseSyncInstance | null = null;
  private dbPath: string | null = null;
  private initializePromise: Promise<void> | null = null;
  // db The path cannot be from the process level _dataBaseDir (getTasksIndexDatabasePath)The analysis:
  // vitest threads The pool will run multiple test files in the same process, each file setDataBaseDir(tempDir)
  // each other covered the overall value, resulting in repo with naked SQL Write into the real library in the parallel window ~/.orvlet/v2 (History of Dirty Data
  // /tmp/ws The series is therefore polluted.) change to the construction period fixed one dbPath, Tested by addiction to the injection into the temporary library pathway,
  // The production path is not returning getTasksIndexDatabasePath, Compatible with the back.
  private readonly resolvedDbPath: string | null;

  constructor(
    dbPath?: string,
    private readonly startupBusyTimeoutMs = 5000,
  ) {
    this.resolvedDbPath = dbPath?.trim() || null;
  }

  private resolveDbPath(): string {
    return this.resolvedDbPath ?? getTasksIndexDatabasePath();
  }

  async ensureReady(): Promise<void> {
    const path = this.resolveDbPath();
    if (this.dbPath && this.dbPath !== path) {
      this.close();
    }
    if (!this.initializePromise) {
      this.initializePromise = this.initialize(path).catch((error) => {
        this.close();
        throw error;
      });
    }
    await this.initializePromise;
  }

  close(options?: { throwOnError?: boolean }): void {
    let closeError: unknown;
    try {
      this.db?.close();
    } catch (error) {
      closeError = error;
      // ignore
    }
    this.db = null;
    this.dbPath = null;
    this.initializePromise = null;
    if (options?.throwOnError && closeError) throw closeError;
  }

  private async initialize(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    if (!this.db) {
      this.db = new DatabaseSync(path);
      this.dbPath = path;
      this.db.exec(`PRAGMA busy_timeout = ${this.startupBusyTimeoutMs}`);
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
    }
    // Worker The original preparation of the route has been completed, and the business connection is no longer repeated the full table repair.
    if (isTasksStoragePrepared(path, this.db)) return;
    if (!isTasksStorageMigrated(path, this.db)) runTasksDatabaseMigrations(this.db);
  }

  private getDatabase(): DatabaseSyncInstance {
    if (!this.db) {
      throw new Error("AutomationRepo Not initialized: first await ensureReady()");
    }
    return this.db;
  }

  // workspaceKey Requirements for entering the school (writing)/Only check the route,Prevented workspace Over the border; dismissed=Not filtered,
  // of scheduler/host by trans workspace Use of the conditioning machine.
  private getRow(automationId: string, workspaceKey?: string): AutomationRow | null {
    const row = this.getDatabase()
      .prepare(
        `SELECT * FROM automations
        WHERE automation_id = @id
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .get({ id: automationId, workspace_key: workspaceKey ?? null }) as AutomationRow | undefined;
    return row ?? null;
  }

  // ---- management CRUD ----

  async create(
    params: OrvletAutomationCreateParams,
    options: { nextRunAt: number | null; lifecycleStatus?: OrvletAutomationLifecycleStatus },
  ): Promise<OrvletAutomation> {
    assertContextMode(params);
    assertValidAutomationMode(params.mode);
    // specs/scheduled-tasks.md: only the three policies are stored; missedRunAt may only be cleared.
    assertValidCatchUpParams(params);
    assertValidAutomationAgentProfile(params);
    assertValidAutomationExecutionTarget(params);
    const outputSchema = serializeScheduleOutputSchema(params.outputSchema, params.prompt, params.executionTarget !== undefined);
    assertValidIdleTaskParams(params);
    assertValidExtraProjects(params.extraProjects, {
      targetTaskId: params.targetTaskId,
      hasRunnerTarget: params.executionTarget !== undefined,
      hasAgentProfile: params.agentProfile !== undefined,
      isIdle: params.idleConditions !== undefined,
    });
    const baseBranch = assertValidBaseBranch(params.baseBranch, {
      targetTaskId: params.targetTaskId,
      hasRunnerTarget: params.executionTarget !== undefined,
      isIdle: params.idleConditions !== undefined,
    });
    await this.ensureReady();
    const now = Date.now();
    const automationId = `automation-${randomUUID()}`;
    const workspaceKey = resolveWorkspaceKey({
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
    });
    const db = this.getDatabase();
    // Use BEGIN IMMEDIATE transaction to atomic check-and-insert, preventing concurrent requests
    // from exceeding the maximum automation limit.
    db.exec("BEGIN IMMEDIATE");
    try {
      const countRow = db.prepare("SELECT COUNT(*) AS count FROM automations").get() as {
        count: number | bigint;
      };
      if (Number(countRow.count) >= AUTOMATION_CREATE_LIMIT) {
        throw new AutomationCreateLimitError();
      }
      db.prepare(
        `INSERT INTO automations (
          automation_id, title, cron_expr, prompt, output_schema, model, provider, model_selection,
          workspace_key, workspace_path, workspace_identity, target_task_id, location_kind,
          recurring, max_runs, end_at, schedule_rule, schedule_edited_by_user, run_budget,
          event_trigger, catch_up_policy, agent_profile, execution_target, idle_conditions,
          rrule, extra_projects, manual_only, base_branch, context_mode, context_revision,
          run_count, enabled, lifecycle_status,
          next_run_at, last_run_at, running, claimed_at,
          dispatch_status, dispatch_attempts, retry_at, last_error,
          mode, thought_level,
          created_at, updated_at
        ) VALUES (
          @automation_id, @title, @cron_expr, @prompt, @output_schema, @model, @provider, @model_selection,
          @workspace_key, @workspace_path, @workspace_identity, @target_task_id, 'local',
          @recurring, @max_runs, @end_at, @schedule_rule, 0, @run_budget,
          @event_trigger, @catch_up_policy, @agent_profile, @execution_target, @idle_conditions,
          @rrule, @extra_projects, @manual_only, @base_branch, @context_mode, @context_revision,
          0, @enabled, @lifecycle_status,
          @next_run_at, NULL, 0, NULL,
          'idle', 0, NULL, NULL,
          @mode, @thought_level,
          @created_at, @updated_at
        )`,
      ).run({
        automation_id: automationId,
        title: params.title,
        cron_expr: params.cronExpr,
        prompt: params.prompt,
        output_schema: outputSchema,
        model: null,
        provider: null,
        // The manifest empty value of the task configuration and not migrated yet SQL NULL Separated by; run of SQL NULL The freezing meaning is unchanged.
        model_selection: serializeAutomationModelSelection(params.modelSelection) ?? "null",
        mode: params.mode ?? null,
        thought_level: null,
        workspace_key: workspaceKey,
        workspace_path: params.workspacePath,
        workspace_identity: params.workspaceIdentity ?? null,
        target_task_id: params.targetTaskId ?? null,
        context_mode: params.contextMode ?? null,
        context_revision: randomUUID(),
        recurring: params.recurring ? 1 : 0,
        max_runs: params.maxRuns ?? null,
        end_at: params.endAt ?? null,
        schedule_rule: params.scheduleRule ? JSON.stringify(params.scheduleRule) : null,
        run_budget: serializeAutomationRunBudget(params.budget),
        event_trigger: serializeAutomationEventTrigger(params.eventTrigger),
        catch_up_policy: params.catchUpPolicy ?? null,
        agent_profile: params.agentProfile ?? null,
        execution_target: params.executionTarget ? JSON.stringify(automationExecutionTargetSchema.parse(params.executionTarget)) : null,
        idle_conditions: params.idleConditions ? JSON.stringify(idleTaskConditionsSchema.parse(params.idleConditions)) : null,
        rrule: params.rrule ?? null,
        extra_projects: serializeExtraProjects(params.extraProjects),
        manual_only: params.manualOnly ? 1 : 0,
        base_branch: baseBranch,
        enabled: options.lifecycleStatus === "completed" ? 0 : 1,
        lifecycle_status: options.lifecycleStatus ?? "active",
        next_run_at: options.nextRunAt,
        created_at: now,
        updated_at: now,
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return rowToAutomation(this.getRow(automationId)!);
  }

  /** Whether any automation row exists, of any kind or state (specs/scheduled-tasks.md, "When the scheduler process starts"). */
  async hasAny(): Promise<boolean> {
    await this.ensureReady();
    return this.getDatabase().prepare("SELECT 1 FROM automations LIMIT 1").get() !== undefined;
  }

  async list(scope?: {
    workspacePath?: string;
    workspaceIdentity?: string;
  }): Promise<OrvletAutomation[]> {
    await this.ensureReady();
    const workspaceKey = scope?.workspacePath
      ? resolveWorkspaceKey({
          workspacePath: scope.workspacePath,
          workspaceIdentity: scope.workspaceIdentity,
        })
      : null;
    const rows = this.getDatabase()
      .prepare(
        `SELECT * FROM automations
        WHERE (@workspace_key IS NULL OR workspace_key = @workspace_key)
        ORDER BY created_at DESC`,
      )
      .all({ workspace_key: workspaceKey }) as unknown as AutomationRow[];
    return rows.map(rowToAutomation);
  }

  /** First sending dedicated reading: the list can show unlinked tasks, but the sending does not consider the damaged value as a default follow. */
  async getModelSelectionForDispatch(
    automationId: string,
    workspaceKey: string,
  ): Promise<ModelSelection | undefined> {
    await this.ensureReady();
    const row = this.getRow(automationId, workspaceKey);
    if (!row) throw new Error("Automation Does not exist or does not belong to the current workspace");
    const selection = readAutomationModelSelection(row);
    if (selection) return selection;
    // Migration has written the old default as JSON null. SQL NULL It is a lack of configuration, it is not possible to decide on the old column to perform the default value.
    const followsWorkspace = row.model_selection === "null";
    if (!followsWorkspace) throw new Error("This automation has no usable model. Open it, choose a model and thinking level, and save it.");
    return undefined;
  }

  async hasTaskBinding(scope: {
    workspacePath: string;
    workspaceIdentity?: string;
    targetTaskId: string;
  }): Promise<boolean> {
    await this.ensureReady();
    const workspaceKey = resolveWorkspaceKey(scope);
    // CronCreate The past is to judge one session Read and order the full list of affiliations, arbitrarily no matter
    // Showing field damage will make the security query fail. here only query authorized judgment itself, and strictly restricted workspaceKey.
    const row = this.getDatabase()
      .prepare(
        `SELECT 1 AS bound FROM automations
        WHERE workspace_key = @workspace_key AND target_task_id = @target_task_id
        LIMIT 1`,
      )
      .get({ workspace_key: workspaceKey, target_task_id: scope.targetTaskId }) as
      | { bound: number }
      | undefined;
    return row !== undefined;
  }

  /** Ids of the scheduled tasks bound to any of these tasks (rows 3212: they go with the task). */
  async listIdsBoundToTasks(
    scope: { workspacePath: string; workspaceIdentity?: string },
    taskIds: readonly string[],
  ): Promise<string[]> {
    await this.ensureReady();
    const workspaceKey = resolveWorkspaceKey(scope);
    const ids: string[] = [];
    const statement = this.getDatabase().prepare(
      "SELECT automation_id AS id FROM automations WHERE workspace_key = @workspace_key AND target_task_id = @target_task_id",
    );
    for (const taskId of new Set(taskIds)) {
      for (const row of statement.all({ workspace_key: workspaceKey, target_task_id: taskId }) as Array<{ id: string }>) {
        ids.push(row.id);
      }
    }
    return ids;
  }

  async get(automationId: string, workspaceKey?: string): Promise<OrvletAutomation | null> {
    await this.ensureReady();
    const row = this.getRow(automationId, workspaceKey);
    return row ? rowToAutomation(row) : null;
  }

  /** maxRuns The life cycle rate is only statistical timely shipping; manual run It belongs only Card The cumulative show. */
  async getScheduledRunCount(automationId: string, workspaceKey?: string): Promise<number | null> {
    await this.ensureReady();
    const row = this.getRow(automationId, workspaceKey);
    return row?.scheduled_run_count ?? null;
  }

  /**
   * Edit defined fields. the calling party will enter the recount after request nextRunAt (Changed cron_expr and the new lifecycleStatus
   * (Changed recurring/max_runs The warehouse does not notice cron The word. change cron_expr Time is empty retry The state.
   */
  async update(
    automationId: string,
    params: OrvletAutomationUpdateParams,
    options?: {
      nextRunAt?: number | null;
      lifecycleStatus?: OrvletAutomationLifecycleStatus;
      resetRetry?: boolean;
    },
    workspaceKey?: string,
  ): Promise<OrvletAutomation | null> {
    assertValidAutomationMode(params.mode);
    // specs/scheduled-tasks.md: only the three policies are stored; missedRunAt may only be cleared.
    assertValidCatchUpParams(params);
    await this.ensureReady();
    const existing = this.getRow(automationId, workspaceKey);
    if (!existing) return null;
    if (params.contextMode !== undefined || params.extraProjects !== undefined) {
      assertContextMode({ ...rowToAutomation(existing), ...params, contextMode: params.contextMode ?? existing.context_mode ?? undefined } as OrvletAutomationCreateParams);
      if (existing.target_task_id && params.contextMode !== undefined && params.contextMode !== readContextMode(existing)) {
        throw new Error("A bound schedule keeps its context mode. Create another schedule to change it.");
      }
    }
    // An idle-time task keeps its one-shot schedule and its Plan / Ask mode (specs/idle-time-tasks.md).
    if (existing.idle_conditions) assertIdleTaskUpdate(params);
    const effectiveExtraProjects =
      params.extraProjects !== undefined
        ? params.extraProjects ?? []
        : readExtraProjects(existing.extra_projects).extraProjects ?? [];
    const effectiveBaseBranchRaw =
      params.baseBranch !== undefined ? params.baseBranch : (existing.base_branch ?? null);
    let nextTargetTaskId: string | null = existing.target_task_id;
    let nextPreviousTargetTaskId: string | null = existing.previous_target_task_id ?? null;
    let nextTargetTaskMovedAt: number | null = existing.target_task_moved_at ?? null;
    if (params.targetTaskId !== undefined) {
      const move = validateScheduledTaskTargetMove({
        currentTargetTaskId: existing.target_task_id,
        nextTargetTaskId: params.targetTaskId,
        hasRunnerTarget: Boolean(existing.execution_target),
        hasAgentProfile: Boolean(existing.agent_profile),
        isIdle: Boolean(existing.idle_conditions),
        hasExtraProjects: effectiveExtraProjects.length > 0,
        hasBaseBranch: Boolean(effectiveBaseBranchRaw?.trim()),
      });
      if (!move.ok) {
        throw new Error(move.error);
      }
      nextTargetTaskId = move.nextTargetTaskId;
      if (move.changed) {
        nextPreviousTargetTaskId = move.previousTargetTaskId;
        nextTargetTaskMovedAt = Date.now();
      }
    }
    if (params.extraProjects !== undefined) {
      assertValidExtraProjects(params.extraProjects, {
        targetTaskId: nextTargetTaskId,
        hasRunnerTarget: Boolean(existing.execution_target),
        hasAgentProfile: Boolean(existing.agent_profile),
        isIdle: Boolean(existing.idle_conditions),
      });
    }
    const nextBaseBranch =
      params.baseBranch === undefined
        ? (existing.base_branch ?? null)
        : assertValidBaseBranch(params.baseBranch, {
            targetTaskId: nextTargetTaskId,
            hasRunnerTarget: Boolean(existing.execution_target),
            isIdle: Boolean(existing.idle_conditions),
          });
    if (params.rrule) {
      const parsedRule = parseAutomationRRule(params.rrule, Date.now());
      if (!parsedRule.ok) throw new Error(parsedRule.error);
    }
    const now = Date.now();
    const next: AutomationRow = {
      ...existing,
      target_task_id: nextTargetTaskId,
      previous_target_task_id: nextPreviousTargetTaskId,
      target_task_moved_at: nextTargetTaskMovedAt,
      context_mode: params.contextMode ?? existing.context_mode ?? null,
      context_revision: randomUUID(),
      title: params.title ?? existing.title,
      cron_expr: params.cronExpr ?? existing.cron_expr,
      prompt: params.prompt ?? existing.prompt,
      output_schema: params.outputSchema === undefined && params.prompt === undefined
        ? existing.output_schema
        : serializeScheduleOutputSchema(
            params.outputSchema === undefined ? contextOperations.readScheduledOutputSchema(existing.output_schema) : params.outputSchema ?? undefined,
            params.prompt ?? existing.prompt,
            Boolean(existing.execution_target),
          ),
      // The old three columns are reserved for rollback only; editors such as titles cannot clear old options that have not yet been moved or can not participate in running readings for the new edition.
      model: existing.model,
      provider: existing.provider,
      model_selection:
        params.modelSelection === undefined
          ? existing.model_selection
          : (serializeAutomationModelSelection(params.modelSelection ?? undefined) ?? "null"),
      mode: params.mode === undefined ? existing.mode : params.mode,
      thought_level: existing.thought_level,
      recurring: params.recurring === undefined ? existing.recurring : params.recurring ? 1 : 0,
      max_runs: params.maxRuns === undefined ? existing.max_runs : params.maxRuns,
      end_at: params.endAt === undefined ? existing.end_at : params.endAt,
      schedule_rule:
        params.scheduleRule === undefined
          ? existing.schedule_rule
          : params.scheduleRule
            ? JSON.stringify(params.scheduleRule)
            : null,
      schedule_edited_by_user:
        params.scheduleEditedByUser === undefined
          ? existing.schedule_edited_by_user
          : params.scheduleEditedByUser
            ? 1
            : 0,
      run_budget:
        params.budget === undefined
          ? (existing.run_budget ?? null)
          : serializeAutomationRunBudget(params.budget ?? undefined),
      event_trigger:
        params.eventTrigger === undefined
          ? (existing.event_trigger ?? null)
          : serializeAutomationEventTrigger(params.eventTrigger),
      // A changed trigger starts from a new baseline (specs/automation-triggers.md "Baseline").
      event_state:
        params.eventTrigger === undefined ? (existing.event_state ?? null) : null,
      catch_up_policy:
        params.catchUpPolicy === undefined ? (existing.catch_up_policy ?? null) : params.catchUpPolicy,
      missed_run_at: params.missedRunAt === null ? null : (existing.missed_run_at ?? null),
      rrule: params.rrule === undefined ? (existing.rrule ?? null) : params.rrule,
      extra_projects:
        params.extraProjects === undefined ? (existing.extra_projects ?? null) : serializeExtraProjects(params.extraProjects),
      manual_only: params.manualOnly === undefined ? (existing.manual_only ?? 0) : params.manualOnly ? 1 : 0,
      base_branch: nextBaseBranch,
      next_run_at: options?.nextRunAt === undefined ? existing.next_run_at : options.nextRunAt,
      lifecycle_status: options?.lifecycleStatus ?? existing.lifecycle_status,
      dispatch_attempts: options?.resetRetry ? 0 : existing.dispatch_attempts,
      retry_at: options?.resetRetry ? null : existing.retry_at,
      dispatch_status: options?.resetRetry ? "idle" : existing.dispatch_status,
      // enabled tracks lifecycleStatus: active -> 1; completed/failed/paused -> 0;
      // otherwise preserve existing enabled state.
      enabled: options?.lifecycleStatus
        ? options.lifecycleStatus === "active"
          ? 1
          : 0
        : existing.enabled,
      updated_at: now,
    };
    this.writeRow(next);
    return rowToAutomation(next);
  }

  async reserveContextOperation(input: Parameters<typeof contextOperations.reserveContextOperation>[1]) {
    await this.ensureReady(); return contextOperations.reserveContextOperation(this.getDatabase(), input);
  }
  async rejectUnsubmittedContextOperation(operationId:string):Promise<boolean>{
    await this.ensureReady();return contextOperations.rejectUnsubmittedContextOperation(this.getDatabase(),operationId);
  }
  async validateContextOperation(operationId: string): Promise<void> {
    await this.ensureReady(); contextOperations.validateContextOperation(this.getDatabase(), operationId);
  }
  async retainContextRecovery(automationId: string, runId: string, now: number): Promise<void> {
    await this.ensureReady(); const db=this.getDatabase();
    db.prepare("UPDATE automations SET running=0,claimed_at=NULL,retry_at=?,last_error='Awaiting original scheduled admission receipt' WHERE automation_id=? AND context_operation_id=?")
      .run(now+DISPATCH_RETRY_BASE_MS,automationId,runId);
    db.prepare("UPDATE automation_runs SET dispatch_status='claimed',updated_at=? WHERE run_id=? AND dispatch_status<>'dispatched'").run(now,runId);
  }
  async authorizeContextOperation(operationId: string): Promise<void> {
    await this.ensureReady(); contextOperations.authorizeContextOperation(this.getDatabase(), operationId);
  }
  async settleContextOperation(operationId: string, disposition: "accepted" | "rejected"): Promise<void> {
    await this.ensureReady(); contextOperations.settleContextOperation(this.getDatabase(), operationId, disposition);
  }
  async getContextOperation(operationId: string) {
    await this.ensureReady(); return contextOperations.readContextOperation(this.getDatabase(),operationId);
  }
  async pendingContextOperation(automationId: string) {
    await this.ensureReady(); return contextOperations.pendingContextOperation(this.getDatabase(), automationId);
  }

  /** Bounded restart reconciliation; reads frozen accepted operations without replaying admission. */
  async listOutstandingContextRuns(limit = 100) {
    await this.ensureReady();
    const db = this.getDatabase();
    const rows = db.prepare(`SELECT r.* FROM automation_runs r
      JOIN automation_context_operations o ON o.operation_id=r.run_id
      WHERE o.phase='accepted' AND r.dispatch_status='dispatched'
        AND (r.outcome IS NULL OR r.outcome='running') ORDER BY r.created_at LIMIT ?`)
      .all(Math.max(1, Math.min(100, limit))) as unknown as AutomationRunRow[];
    return rows.flatMap(row => {
      const saved = contextOperations.readContextOperation(db, row.run_id);
      return saved ? [{run: rowToRun(row), operation: saved.operation}] : [];
    });
  }


  async delete(automationId: string, workspaceKey?: string): Promise<boolean> {
    await this.ensureReady();
    const result = this.getDatabase()
      .prepare(
        `DELETE FROM automations
        WHERE automation_id = @id
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .run({ id: automationId, workspace_key: workspaceKey ?? null });
    return result.changes > 0;
  }

  /**
   * suspended / to recover. paused ↔ active, retain next_run_at / run_count. Resuming a paused
   * automation clears its event baseline, so an event trigger never fires for a state that arose
   * while it was not watching (specs/automation-triggers.md "Baseline").
   */
  async setEnabled(automationId: string, enabled: boolean, workspaceKey?: string): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(
        `UPDATE automations
        SET enabled = @enabled,
            lifecycle_status = @lifecycle_status,
            event_state = CASE WHEN @enabled = 1 AND enabled = 0 THEN NULL ELSE event_state END,
            updated_at = @now
        WHERE automation_id = @id
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .run({
        id: automationId,
        enabled: enabled ? 1 : 0,
        lifecycle_status: enabled ? "active" : "paused",
        now: Date.now(),
        workspace_key: workspaceKey ?? null,
      });
  }

  /** Final task manual run: back active, The number and the test, nextRunAt Recalled by the calling party. */
  async restart(
    automationId: string,
    options: { nextRunAt: number | null },
    workspaceKey?: string,
  ): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(
        `UPDATE automations
        SET lifecycle_status = 'active',
            enabled = 1,
            run_count = 0,
            scheduled_run_count = 0,
            dispatch_attempts = 0,
            retry_at = NULL,
            dispatch_status = 'idle',
            running = 0,
            claimed_at = NULL,
            next_run_at = @next_run_at,
            last_error = NULL,
            updated_at = @now
        WHERE automation_id = @id
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .run({
        id: automationId,
        next_run_at: options.nextRunAt,
        now: Date.now(),
        workspace_key: workspaceKey ?? null,
      });
  }

  /**
   * Run immediately: Write from the current host directly held manual run, not modified automation of cron Planning/The life cycle.
   * The straight route has not been occupied automation running Lock, continuous click and send to the same target task,
   * Then make the model revision Take the one another. here is the rest scheduler of single-flight the lock; host Released after payment.
   * attempts=1 declaration that it has been delivered directly to the sender; scheduler It will only be recovered after overtime recognition.
   */
  async runNow(
    automationId: string,
    options: {
      now: number; eventTrigger?: OrvletAutomationEventTriggerKind;
      expectedEventTrigger?: OrvletAutomationEventTrigger;
      githubWebhookDeliveryId?: string;
    },
    workspaceKey?: string,
  ): Promise<ClaimedManualAutomationRun | null> {
    const trigger: OrvletAutomationTrigger = options.eventTrigger ?? "manual";
    await this.ensureReady();
    const db = this.getDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `UPDATE automations
        SET running = 0, claimed_at = NULL
        WHERE running = 1 AND claimed_at IS NOT NULL AND claimed_at <= @stale`,
      ).run({ stale: options.now - CLAIM_STALE_MS });

      const row = this.getRow(automationId, workspaceKey);
      if (!row) {
        db.exec("COMMIT");
        return null;
      }

      let signedState: OrvletAutomationEventState | null = null;
      if (trigger === "github-pull-request-webhook") {
        if (!row.enabled || row.lifecycle_status !== "active" || row.location_kind !== "local" ||
          isRemoteWorkspaceIdentity(row.workspace_identity?.trim() || row.workspace_path) ||
          !options.expectedEventTrigger || row.event_trigger !== serializeAutomationEventTrigger(options.expectedEventTrigger) ||
          !options.githubWebhookDeliveryId) {
          db.exec("COMMIT");
          return null;
        }
        signedState = consumeGitHubWebhookDelivery(parseStoredAutomationEventState(row.event_state), options.githubWebhookDeliveryId, options.now);
        if (!signedState) { db.exec("COMMIT"); return null; }
      }

      const claimed = db
        .prepare(
          `UPDATE automations
          SET manual_claim_run_id = NULL, running = 1, claimed_at = @now, updated_at = @now
          WHERE automation_id = @id
            AND running = 0
            AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
        )
        .run({
          id: automationId,
          now: options.now,
          workspace_key: workspaceKey ?? null,
        });
      if (claimed.changes !== 1) {
        db.exec("COMMIT");
        return null;
      }

      if (signedState) {
        db.prepare("UPDATE automations SET event_state = @state WHERE automation_id = @id")
          .run({ id: automationId, state: JSON.stringify(signedState) });
      }

      // Event runs share the manual (immediate) path; their kind is stored in the trigger column.
      const runId = `${automationId}:${trigger === "manual" ? "manual" : "event"}:${randomUUID()}`;
      db.prepare(
        `INSERT INTO automation_runs (
          run_id, automation_id, workspace_key, scheduled_at, trigger,
          model_selection, dispatch_status, attempts, created_at, updated_at
        ) VALUES (
          @run_id, @automation_id, @workspace_key, @scheduled_at, @trigger,
          @model_selection, 'claimed', 1, @now, @now
        )`,
      ).run({
        trigger,
        run_id: runId,
        automation_id: automationId,
        workspace_key: row.workspace_key,
        scheduled_at: options.now,
        // Recognition has not yet reached the goal Host Analysis; the original intention remains automation, run The first sentence is fixed again.
        model_selection: null,
        now: options.now,
      });
      db.prepare("UPDATE automations SET manual_claim_run_id=? WHERE automation_id=? AND workspace_key=?")
        .run(runId, automationId, row.workspace_key);
      db.exec("COMMIT");
      return {
        automation: rowToAutomation({
          ...row,
          running: 1,
          claimed_at: options.now,
          updated_at: options.now,
        }),
        run: rowToRun({
          run_id: runId,
          automation_id: automationId,
          workspace_key: row.workspace_key,
          scheduled_at: options.now,
          trigger,
          model_selection: null,
          dispatch_status: "claimed",
          outcome: null,
          session_id: null,
          error: null,
          attempts: 1,
          created_at: options.now,
          updated_at: options.now,
        }),
      };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---- Modification of state ----

  /**
   * single-flight Date of recognition: Atomic running=0→1. Recycling of time ( claimed_at The deadly zombie.
   * due See at the same time next_run_at and retry_at, The end of any time due.
   */
  async claimDue(now: number): Promise<OrvletAutomation[]> {
    await this.ensureReady();
    const db = this.getDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      // The deadline is the scheduled boundary; the deadline is to switch the deadline prior to avoid continuing to be normal cron or retry to recognize.
      db.prepare(
        `UPDATE automations
        SET lifecycle_status = 'completed', enabled = 0, next_run_at = NULL,
            retry_at = NULL, running = 0, claimed_at = NULL, updated_at = @now
        WHERE enabled = 1 AND end_at IS NOT NULL AND end_at < @now AND context_operation_id IS NULL`,
      ).run({ now });
      // Recovering the Zombie Identification (The Owner Collapses, running=1 but claimed_at The expiration).
      db.prepare(
        `UPDATE automations
        SET running = 0, claimed_at = NULL
        WHERE running = 1 AND claimed_at IS NOT NULL AND claimed_at <= @stale`,
      ).run({ stale: now - CLAIM_STALE_MS });
      // Conditions of recognition: enabled And not on the way.
      // - There is retry_at (transient excluding: only by retry_at end of recognition, neglect next_run_at —
      //   otherwise next_run_at Staying in the past will let evacuation be avoided, every tick Repeat immediately. next_run_at No change
      //   Repeat the same test runId (scheduler using next_run_at to do scheduledAt).
      // - none retry_at: by next_run_at termination of recognition.
      const dueRows = db
        .prepare(
          `SELECT * FROM automations
          WHERE running = 0 AND (
            context_operation_id IS NOT NULL
            OR (enabled = 1 AND (
              (retry_at IS NOT NULL AND retry_at <= @now)
              OR (retry_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= @now)
            ))
          )`,
        )
        .all({ now }) as unknown as AutomationRow[];
      const claimed: OrvletAutomation[] = [];
      const claim = db.prepare(
        `UPDATE automations
        SET manual_claim_run_id = NULL, running = 1, claimed_at = @now, dispatch_status = 'claimed', updated_at = @now
        WHERE automation_id = @id AND running = 0`,
      );
      for (const row of dueRows) {
        const res = claim.run({ id: row.automation_id, now });
        if (res.changes === 1) {
          claimed.push(
            rowToAutomation({
              ...row,
              running: 1,
              claimed_at: now,
              dispatch_status: "claimed",
            }),
          );
        }
      }
      db.exec("COMMIT");
      return claimed;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Recognition UI"Immediately operated manual run.
   * Immediately operating cannot be changed next_run_at, Otherwise it will be contaminated cron The rhythm; manual run Use of automation_runs
   * Companion, short occupation automation running Lock to avoid and temporarily trigger and send the same task.
   */
  async claimManualRuns(now: number): Promise<ClaimedManualAutomationRun[]> {
    await this.ensureReady();
    const db = this.getDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `UPDATE automations
        SET running = 0, claimed_at = NULL
        WHERE running = 1 AND claimed_at IS NOT NULL AND claimed_at <= @stale`,
      ).run({ stale: now - CLAIM_STALE_MS });

      const rows = db
        .prepare(
          `SELECT
            a.automation_id AS a_automation_id,
            a.title AS a_title,
            a.cron_expr AS a_cron_expr,
            a.prompt AS a_prompt,
            a.output_schema AS a_output_schema,
            a.model AS a_model,
            a.provider AS a_provider,
            a.model_selection AS a_model_selection,
            a.mode AS a_mode,
            a.thought_level AS a_thought_level,
            a.workspace_key AS a_workspace_key,
            a.workspace_path AS a_workspace_path,
            a.workspace_identity AS a_workspace_identity,
            a.target_task_id AS a_target_task_id,
            a.location_kind AS a_location_kind,
            a.recurring AS a_recurring,
            a.max_runs AS a_max_runs,
            a.end_at AS a_end_at,
            a.schedule_rule AS a_schedule_rule,
            a.schedule_edited_by_user AS a_schedule_edited_by_user,
            a.run_budget AS a_run_budget,
            a.event_trigger AS a_event_trigger,
            a.event_state AS a_event_state,
            a.run_count AS a_run_count,
            a.scheduled_run_count AS a_scheduled_run_count,
            a.enabled AS a_enabled,
            a.lifecycle_status AS a_lifecycle_status,
            a.next_run_at AS a_next_run_at,
            a.last_run_at AS a_last_run_at,
            a.running AS a_running,
            a.claimed_at AS a_claimed_at,
            a.dispatch_status AS a_dispatch_status,
            a.dispatch_attempts AS a_dispatch_attempts,
            a.retry_at AS a_retry_at,
            a.last_error AS a_last_error,
            a.created_at AS a_created_at,
            a.updated_at AS a_updated_at,
            r.run_id AS r_run_id,
            r.automation_id AS r_automation_id,
            r.workspace_key AS r_workspace_key,
            r.scheduled_at AS r_scheduled_at,
            r.trigger AS r_trigger,
            r.model_selection AS r_model_selection,
            r.dispatch_status AS r_dispatch_status,
            r.outcome AS r_outcome,
            r.session_id AS r_session_id,
            r.error AS r_error,
            r.attempts AS r_attempts,
            r.created_at AS r_created_at,
            r.updated_at AS r_updated_at
          FROM automation_runs r
          JOIN automations a ON a.automation_id = r.automation_id
          WHERE r.trigger <> 'schedule'
            AND r.dispatch_status = 'claimed'
            AND a.running = 0
            AND (r.attempts = 0 OR r.updated_at <= @stale)
          ORDER BY r.created_at ASC`,
        )
        .all({ stale: now - CLAIM_STALE_MS }) as unknown as Array<Record<string, unknown>>;

      const claimed: ClaimedManualAutomationRun[] = [];
      const claimAutomation = db.prepare(
        `UPDATE automations
        SET manual_claim_run_id = @run_id, running = 1, claimed_at = @now, updated_at = @now
        WHERE automation_id = @id AND running = 0`,
      );
      const claimRun = db.prepare(
        `UPDATE automation_runs
        SET attempts = attempts + 1, updated_at = @now
        WHERE run_id = @run_id AND trigger <> 'schedule' AND dispatch_status = 'claimed'`,
      );

      for (const row of rows) {
        const automationId = row["a_automation_id"] as string;
        const runId = row["r_run_id"] as string;
        const res = claimAutomation.run({ id: automationId, run_id: runId, now });
        if (res.changes !== 1) continue;
        claimRun.run({ run_id: runId, now });
        claimed.push({
          automation: rowToAutomation({
            automation_id: automationId,
            title: row["a_title"] as string,
            cron_expr: row["a_cron_expr"] as string,
            prompt: row["a_prompt"] as string,
            output_schema: row["a_output_schema"] as string | null,
            model: (row["a_model"] as string | null) ?? null,
            provider: (row["a_provider"] as string | null) ?? null,
            model_selection: (row["a_model_selection"] as string | null) ?? null,
            mode: (row["a_mode"] as string | null) ?? null,
            thought_level: (row["a_thought_level"] as string | null) ?? null,
            workspace_key: row["a_workspace_key"] as string,
            workspace_path: row["a_workspace_path"] as string,
            workspace_identity: (row["a_workspace_identity"] as string | null) ?? null,
            target_task_id: (row["a_target_task_id"] as string | null) ?? null,
            location_kind: row["a_location_kind"] as string,
            recurring: row["a_recurring"] as number,
            max_runs: (row["a_max_runs"] as number | null) ?? null,
            end_at: (row["a_end_at"] as number | null) ?? null,
            schedule_rule: (row["a_schedule_rule"] as string | null) ?? null,
            schedule_edited_by_user: row["a_schedule_edited_by_user"] as number,
            run_budget: (row["a_run_budget"] as string | null) ?? null,
            event_trigger: (row["a_event_trigger"] as string | null) ?? null,
            event_state: (row["a_event_state"] as string | null) ?? null,
            run_count: row["a_run_count"] as number,
            scheduled_run_count: row["a_scheduled_run_count"] as number,
            enabled: row["a_enabled"] as number,
            lifecycle_status: row["a_lifecycle_status"] as string,
            next_run_at: (row["a_next_run_at"] as number | null) ?? null,
            last_run_at: (row["a_last_run_at"] as number | null) ?? null,
            running: 1,
            claimed_at: now,
            dispatch_status: row["a_dispatch_status"] as string,
            dispatch_attempts: row["a_dispatch_attempts"] as number,
            retry_at: (row["a_retry_at"] as number | null) ?? null,
            last_error: (row["a_last_error"] as string | null) ?? null,
            created_at: row["a_created_at"] as number,
            updated_at: now,
          }),
          run: rowToRun({
            run_id: runId,
            automation_id: row["r_automation_id"] as string,
            workspace_key: row["r_workspace_key"] as string,
            scheduled_at: (row["r_scheduled_at"] as number | null) ?? null,
            trigger: row["r_trigger"] as string,
            model_selection: (row["r_model_selection"] as string | null) ?? null,
            dispatch_status: row["r_dispatch_status"] as string,
            outcome: (row["r_outcome"] as string | null) ?? null,
            session_id: (row["r_session_id"] as string | null) ?? null,
            error: (row["r_error"] as string | null) ?? null,
            attempts: (row["r_attempts"] as number) + 1,
            created_at: row["r_created_at"] as number,
            updated_at: now,
          }),
        });
      }
      db.exec("COMMIT");
      return claimed;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Sending Successful Resolution: Showing the total number and timely number of Sending +1, Writing last_run_at, Testing and reposition running;
   * The Circle Returns active (nextRunAt (a) re-signed by the calling party in accordance with the actual time of delivery);
   * Limited tasks max_runs to turn completed (enabled=0, next_run_at=NULL).
   */
  async markDispatched(
    automationId: string,
    options: { dispatchedAt: number; nextRunAt: number | null; contextOperationId?: string },
  ): Promise<void> {
    await this.ensureReady();
    const db=this.getDatabase(),transaction=options.contextOperationId!==undefined;
    if(transaction)db.exec("BEGIN IMMEDIATE");
    try {
      if(options.contextOperationId && !contextOperations.claimContextSettlement(db,options.contextOperationId,automationId,options.dispatchedAt)) {db.exec("COMMIT");return;}
    const row = this.getRow(automationId);
    if (!row) {if(transaction)db.exec("COMMIT");return;} // Never resurrect a deleted schedule.
    const runCount = row.run_count + 1;
    const scheduledRunCount = row.scheduled_run_count + 1;
    // The limited task ( recurring=0)to the upper limit completed. Unclear setting max_runs Processing by one-time task (default upper limit) 1),
    // Otherwise one-time cron It will always stop active and was cron repeatedly trigger, never ends. here must be used independent
    // scheduled_run_count; run_count Also included manual run, Only used Card The cumulative show.
    const reachedMax = row.recurring === 0 && scheduledRunCount >= (row.max_runs ?? 1);
    // A recurrence rule with COUNT or UNTIL that has no further occurrence ends the task (ledger row 1905).
    const reachedEnd =
      (row.end_at !== null && (options.nextRunAt ?? Infinity) > row.end_at) ||
      (Boolean(row.rrule) && options.nextRunAt === null);
    this.getDatabase()
      .prepare(
        `UPDATE automations
        SET run_count = @run_count,
            scheduled_run_count = @scheduled_run_count,
            last_run_at = @dispatched_at,
            dispatch_status = 'dispatched',
            dispatch_attempts = 0,
            retry_at = NULL,
            last_error = NULL,
            running = 0,
            claimed_at = NULL,
            lifecycle_status = @lifecycle_status,
            enabled = @enabled,
            next_run_at = @next_run_at,
            missed_run_at = NULL,
            idle_wait_reason = NULL,
            updated_at = @now
        WHERE automation_id = @id`,
      )
      .run({
        id: automationId,
        run_count: runCount,
        scheduled_run_count: scheduledRunCount,
        dispatched_at: options.dispatchedAt,
        lifecycle_status: reachedMax || reachedEnd ? "completed" : "active",
        enabled: reachedMax || reachedEnd ? 0 : 1,
        next_run_at: reachedMax || reachedEnd ? null : options.nextRunAt,
        now: options.dispatchedAt,
      });
      if(transaction)db.exec("COMMIT");
    }catch(error){if(transaction)db.exec("ROLLBACK");throw error;}

  }

  /**
   * The failure: transient and aggregate attempts and to avoid writing retry_at; After the upper limit, the cycle task leaves this round to jump down one
   * next_run_at (Conversion of limited assignments failed. permanent Directly failed The end stops.
   */
  async markDispatchFailed(
    automationId: string,
    options: {
      failedAt: number;
      error: string;
      kind: "transient" | "permanent";
      /** transient After the upper limit, the next cycle task is normal next_run_at (The calling party is recalculated). */
      nextRunAt?: number | null;
    },
  ): Promise<void> {
    await this.ensureReady();
    const row = this.getRow(automationId);
    if (!row) return;
    const db = this.getDatabase();
    const now = options.failedAt;
    if (options.kind === "permanent") {
      db.prepare(
        `UPDATE automations
        SET dispatch_status = 'failed_to_dispatch', lifecycle_status = 'failed',
            enabled = 0, running = 0, claimed_at = NULL,
            last_error = @error, updated_at = @now
        WHERE automation_id = @id`,
      ).run({ id: automationId, error: options.error, now });
      return;
    }
    const attempts = row.dispatch_attempts + 1;
    if (attempts >= DISPATCH_MAX_ATTEMPTS) {
      if (row.recurring === 1) {
        // Circle Task: Leaving this round, jumping down a normal one next_run_at, Height test back idle.
        db.prepare(
          `UPDATE automations
          SET dispatch_status = 'idle', dispatch_attempts = 0, retry_at = NULL,
              running = 0, claimed_at = NULL, next_run_at = @next_run_at,
              last_error = @error, updated_at = @now
          WHERE automation_id = @id`,
        ).run({
          id: automationId,
          next_run_at: options.nextRunAt ?? null,
          error: options.error,
          now,
        });
      } else {
        db.prepare(
          `UPDATE automations
          SET dispatch_status = 'failed_to_dispatch', lifecycle_status = 'failed',
              enabled = 0, running = 0, claimed_at = NULL,
              last_error = @error, updated_at = @now
          WHERE automation_id = @id`,
        ).run({ id: automationId, error: options.error, now });
      }
      return;
    }
    // Untold limit: Writing out retry_at, The reposition running Wait for the next round of recognition.
    db.prepare(
      `UPDATE automations
      SET dispatch_status = 'failed_to_dispatch', dispatch_attempts = @attempts,
          retry_at = @retry_at, running = 0, claimed_at = NULL,
          last_error = @error, updated_at = @now
      WHERE automation_id = @id`,
    ).run({
      id: automationId,
      attempts,
      retry_at: computeRetryAt(now, attempts),
      error: options.error,
      now,
    });
  }

  /** Closed/Release at the time: Clean running, retain next_run_at, Failure does not advance. */
  /**
   * A scheduled occurrence the Host deferred (specs/dots.md, "Only while you are away"): the claimed
   * run row is removed, the claim is released and the occurrence moves to `nextRunAt`. Nothing is
   * recorded as run, missed or failed, and the dispatch attempts are unchanged.
   */
  async deferClaimedRun(params: {
    automationId: string;
    runId: string;
    nextRunAt: number;
    /** Idle-time tasks (specs/idle-time-tasks.md): why it waits, shown in the queue. */
    waitReason?: string;
  }): Promise<void> {
    await this.ensureReady();
    const db = this.getDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `DELETE FROM automation_runs WHERE run_id = @run_id AND dispatch_status = 'claimed'`,
      ).run({ run_id: params.runId });
      db.prepare(
        `UPDATE automations
        SET running = 0, claimed_at = NULL, dispatch_status = 'idle', retry_at = NULL,
            next_run_at = @next_run_at, updated_at = @now,
            idle_wait_reason = CASE WHEN idle_conditions IS NOT NULL THEN @wait_reason ELSE idle_wait_reason END
        WHERE automation_id = @id`,
      ).run({
        id: params.automationId,
        next_run_at: params.nextRunAt,
        now: Date.now(),
        wait_reason: params.waitReason?.slice(0, 500) ?? null,
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async releaseClaim(automationId: string): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(
        `UPDATE automations
        SET running = 0, claimed_at = NULL, dispatch_status = 'idle', updated_at = @now
        WHERE automation_id = @id AND running = 1`,
      )
      .run({ id: automationId, now: Date.now() });
  }

  /** manual run Released after the end single-flight Closed, not modified automation The condition of the condition. */
  async releaseManualClaim(automationId: string, workspaceKey: string, runId: string): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(
        `UPDATE automations
        SET running = 0, claimed_at = NULL, manual_claim_run_id = NULL, updated_at = @now
        WHERE automation_id = @id
          AND workspace_key = @workspace_key
          AND running = 1 AND manual_claim_run_id = @run_id
          AND EXISTS (SELECT 1 FROM automation_runs r WHERE r.run_id=@run_id AND r.automation_id=@id AND r.workspace_key=@workspace_key)`,
      )
      .run({ id: automationId, workspace_key: workspaceKey, run_id: runId, now: Date.now() });
  }

  /** host still holding queued/running manual run Rental time, avoiding long tasks scheduler As a zombie recycling. */
  async touchManualClaim(automationId: string, workspaceKey: string, runId: string): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(
        `UPDATE automations
        SET claimed_at = @now, updated_at = @now
        WHERE automation_id = @id
          AND workspace_key = @workspace_key
          AND running = 1 AND manual_claim_run_id = @run_id
          AND EXISTS (SELECT 1 FROM automation_runs r WHERE r.run_id=@run_id AND r.automation_id=@id AND r.workspace_key=@workspace_key)`,
      )
      .run({ id: automationId, workspace_key: workspaceKey, run_id: runId, now: Date.now() });
  }

  /**
   * Missing the trigger window: atomic recording one skipped run + the next_run_at Start to the next future + Recognition of place.
   * Not counted run_count. used scheduler start/Recovered after discovered next_run_at It was far earlier than now The compensation is over.
   * finalize=true To use purely one-time tasks: the target moment has been missed, that is, the final ( completed + Stop the + clear the schedule),
   * No more compatibility scheduleRule The follow-up cycle continues to be implemented.
   */
  async skipAndReschedule(params: {
    automationId: string;
    runId: string;
    workspaceKey: string;
    scheduledAt: number | null;
    reason: string;
    /** Why the occurrence did not run (ledger row 1781); defaults to the Mac having been asleep. */
    skipKind?: OrvletAutomationSkipKind;
    nextRunAt: number | null;
    finalize?: boolean;
    /** `ask` policy: remember the missed occurrence (specs/scheduled-tasks.md). */
    markMissed?: boolean;
    /** The time the notice shows (the most recent missed occurrence); defaults to `scheduledAt`. */
    missedRunAt?: number | null;
  }): Promise<void> {
    await this.ensureReady();
    const db = this.getDatabase();
    const now = Date.now();
    const missedAt = params.missedRunAt ?? params.scheduledAt;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `INSERT INTO automation_runs (
          run_id, automation_id, workspace_key, scheduled_at, trigger,
          dispatch_status, error, skip_kind, attempts, created_at, updated_at
        ) VALUES (@run_id, @automation_id, @workspace_key, @scheduled_at, 'schedule', 'skipped', @reason, @skip_kind, 0, @now, @now)
        ON CONFLICT(run_id) DO UPDATE SET
          dispatch_status = 'skipped', error = excluded.error, skip_kind = excluded.skip_kind, updated_at = excluded.updated_at`,
      ).run({
        run_id: params.runId,
        automation_id: params.automationId,
        workspace_key: params.workspaceKey,
        scheduled_at: params.scheduledAt,
        reason: params.reason,
        skip_kind: params.skipKind ?? "asleep",
        now,
      });
      if (params.finalize) {
        db.prepare(
          `UPDATE automations
          SET lifecycle_status = 'completed', enabled = 0, next_run_at = NULL,
              running = 0, claimed_at = NULL,
              dispatch_status = 'idle', dispatch_attempts = 0, retry_at = NULL,
              missed_run_at = CASE WHEN @mark_missed = 1 THEN @missed_at ELSE missed_run_at END,
              updated_at = @now
          WHERE automation_id = @id`,
        ).run({ id: params.automationId, now, mark_missed: params.markMissed ? 1 : 0, missed_at: missedAt });
      } else {
        db.prepare(
          `UPDATE automations
          SET next_run_at = @next_run_at, running = 0, claimed_at = NULL,
              dispatch_status = 'idle', dispatch_attempts = 0, retry_at = NULL,
              missed_run_at = CASE WHEN @mark_missed = 1 THEN @missed_at ELSE missed_run_at END,
              updated_at = @now
          WHERE automation_id = @id`,
        ).run({
          id: params.automationId,
          next_run_at: params.nextRunAt,
          now,
          mark_missed: params.markMissed ? 1 : 0,
          missed_at: missedAt,
        });
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---- Running history automation_runs ----

  /** to ensure run History is used host outcome Write back, not adding attempts, Avoid and scheduler retry Contamination of each other. */
  async ensureRunClaimed(params: {
    runId: string;
    automationId: string;
    workspaceKey: string;
    scheduledAt: number | null;
    trigger: OrvletAutomationTrigger;
  }): Promise<void> {
    await this.ensureReady();
    const now = Date.now();
    this.getDatabase()
      .prepare(
        `INSERT INTO automation_runs (
          run_id, automation_id, workspace_key, scheduled_at, trigger,
          dispatch_status, attempts, created_at, updated_at
        ) VALUES (@run_id, @automation_id, @workspace_key, @scheduled_at, @trigger, 'claimed', 0, @now, @now)
        ON CONFLICT(run_id) DO NOTHING`,
      )
      .run({
        run_id: params.runId,
        automation_id: params.automationId,
        workspace_key: params.workspaceKey,
        scheduled_at: params.scheduledAt,
        trigger: params.trigger,
        now,
      });
  }

  /** Inserts or updates an automation run record upon claim (retries update the existing run). */
  async upsertRunClaimed(params: {
    runId: string;
    automationId: string;
    workspaceKey: string;
    scheduledAt: number | null;
    trigger: OrvletAutomationTrigger;
    modelSelection?: ModelSelection;
  }): Promise<void> {
    await this.ensureReady();
    const now = Date.now();
    this.getDatabase()
      .prepare(
        `INSERT INTO automation_runs (
          run_id, automation_id, workspace_key, scheduled_at, trigger,
          model_selection, dispatch_status, attempts, created_at, updated_at
        ) VALUES (@run_id, @automation_id, @workspace_key, @scheduled_at, @trigger, @model_selection, 'claimed', 0, @now, @now)
        ON CONFLICT(run_id) DO UPDATE SET
          dispatch_status = 'claimed',
          model_selection = COALESCE(automation_runs.model_selection, excluded.model_selection),
          outcome = NULL,
          error = NULL,
          attempts = attempts + 1,
          updated_at = excluded.updated_at
        WHERE automation_runs.outcome IS NULL OR automation_runs.outcome = 'running'`,
      )
      .run({
        run_id: params.runId,
        automation_id: params.automationId,
        workspace_key: params.workspaceKey,
        scheduled_at: params.scheduledAt,
        trigger: params.trigger,
        model_selection: serializeAutomationModelSelection(params.modelSelection),
        now,
      });
  }

  /**
   * Select First formed Submission Atoms are fixed run Selection; After calling only read the original value.
   * The old is every time transient retry Read all again Host preferred, Causes the same run Change the model.
   */
  async fixRunModelSelection(runId: string, selection: ModelSelection): Promise<ModelSelection> {
    await this.ensureReady();
    const db = this.getDatabase();
    db.prepare(
      `UPDATE automation_runs
       SET model_selection = COALESCE(model_selection, @model_selection), updated_at = @now
       WHERE run_id = @run_id`,
    ).run({
      run_id: runId,
      model_selection: serializeAutomationModelSelection(selection),
      now: Date.now(),
    });
    const row = db
      .prepare(`SELECT model_selection FROM automation_runs WHERE run_id = @run_id`)
      .get({ run_id: runId }) as Pick<AutomationRunRow, "model_selection"> | undefined;
    const fixed = row ? readSerializedModelSelection(row.model_selection) : undefined;
    if (!fixed) throw new Error(`Automation run No existing or unable to fix the model choice: ${runId}`);
    return fixed;
  }

  /** Send the results back run (dispatched filling back session_id / failed_to_dispatch and note error). */
  async markRunDispatch(params: {
    runId: string;
    dispatchStatus: OrvletAutomationRunDispatchStatus;
    sessionId?: string | null;
    error?: string | null;
  }): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(
        `UPDATE automation_runs
        SET dispatch_status = @dispatch_status,
            session_id = COALESCE(@session_id, session_id),
            error = CASE WHEN outcome IS NOT NULL AND outcome <> 'running' THEN error ELSE @error END,
            updated_at = @now
        WHERE run_id = @run_id`,
      )
      .run({
        run_id: params.runId,
        dispatch_status: params.dispatchStatus,
        session_id: params.sessionId ?? null,
        error: params.error ?? null,
        now: Date.now(),
      });
  }

  /**
   * manual run First Sending Successful Settlement: Atomic Update run Accounting and cumulative number of operations.
   * Manual running past only update automation_runs, Card of runCount Therefore, only statistics are temporarily triggered;
   * The same runId It may also be by direct host, scheduler Collapse recovery or late return double settlement, so must
   * dispatch_status First entry dispatched as the boundaries. manual Not to advance cron/maxRuns/lifecycle,
   * Not released single-flight claim, claim Still true turn The end-of-the-counter.
   */
  async markManualRunDispatched(params: {
    runId: string;
    sessionId?: string | null;
    dispatchedAt: number;
  }): Promise<boolean> {
    await this.ensureReady();
    const db = this.getDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      const run = db
        .prepare(
          `SELECT automation_id, workspace_key, dispatch_status
          FROM automation_runs
          WHERE run_id = @run_id AND trigger <> 'schedule'`,
        )
        .get({ run_id: params.runId }) as
        | Pick<AutomationRunRow, "automation_id" | "workspace_key" | "dispatch_status">
        | undefined;
      if (!run || run.dispatch_status === "dispatched") {
        db.exec("COMMIT");
        return false;
      }

      if (contextOperations.readContextOperation(db, params.runId) &&
          !contextOperations.claimContextSettlement(db, params.runId, run.automation_id, params.dispatchedAt)) {
        db.exec("COMMIT");
        return false;
      }
      db.prepare(
        `UPDATE automation_runs
        SET dispatch_status = 'dispatched',
            session_id = COALESCE(@session_id, session_id),
            error = CASE WHEN outcome IS NOT NULL AND outcome <> 'running' THEN error ELSE NULL END,
            updated_at = @now
        WHERE run_id = @run_id AND trigger <> 'schedule' AND dispatch_status <> 'dispatched'`,
      ).run({
        run_id: params.runId,
        session_id: params.sessionId ?? null,
        now: params.dispatchedAt,
      });
      const automationUpdate = db
        .prepare(
          // Run now clears the `ask` policy's missed notice once the run is actually dispatched; a
          // dispatch that fails keeps it, so Run now can be tried again (specs/scheduled-tasks.md).
          `UPDATE automations
          SET run_count = run_count + 1,
              last_run_at = @dispatched_at,
              missed_run_at = NULL,
              updated_at = @now
          WHERE automation_id = @automation_id AND workspace_key = @workspace_key`,
        )
        .run({
          automation_id: run.automation_id,
          workspace_key: run.workspace_key,
          dispatched_at: params.dispatchedAt,
          now: params.dispatchedAt,
        });
      db.exec("COMMIT");
      return automationUpdate.changes > 0;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Atomically settle this run and release only its own manual claim. */
  async settleRunTerminalOutcome(params: {
    runId: string; automationId: string; workspaceKey: string; taskId?: string;
    outcome: Exclude<OrvletAutomationRunOutcome, "running">; error?: string;
  }): Promise<void> {
    await this.ensureReady();
    const db = this.getDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      const run = db.prepare("SELECT * FROM automation_runs WHERE run_id=? AND automation_id=? AND workspace_key=?")
        .get(params.runId, params.automationId, params.workspaceKey) as AutomationRunRow | undefined;
      const op = contextOperations.readContextOperation(db, params.runId)?.operation;
      if (!run || (params.taskId && run.session_id && run.session_id !== params.taskId) ||
          (op && (op.reservation.automationId !== params.automationId || op.reservation.workspaceKey !== params.workspaceKey ||
            (params.taskId && op.reservation.taskId !== params.taskId)))) {
        throw new Error("The terminal result does not match its recorded scheduled run.");
      }
      db.prepare(`UPDATE automation_runs SET outcome=@outcome,error=COALESCE(@error,error),
        session_id=COALESCE(session_id,@task_id),updated_at=@now
        WHERE run_id=@run_id AND (outcome IS NULL OR outcome='running')`)
        .run({run_id:params.runId,outcome:params.outcome,error:params.error ?? null,task_id:params.taskId ?? null,now:Date.now()});
      const effective=db.prepare("SELECT outcome FROM automation_runs WHERE run_id=?").get(params.runId) as {outcome:string};
      contextOperations.settleFirstSuccessfulTask(db,params.runId,effective.outcome);
      db.prepare(`UPDATE automations SET running=0,claimed_at=NULL,manual_claim_run_id=NULL,updated_at=?
        WHERE automation_id=? AND workspace_key=? AND manual_claim_run_id=?`)
        .run(Date.now(),params.automationId,params.workspaceKey,params.runId);
      db.exec("COMMIT");
    } catch(error) { db.exec("ROLLBACK"); throw error; }
  }

  /** session runtime Repeat the results ( running / succeeded / failed / stopped). */
  async markRunOutcome(
    runId: string,
    outcome: OrvletAutomationRunOutcome,
    error?: string,
  ): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(
        `UPDATE automation_runs
        SET outcome = CASE
              WHEN outcome IS NOT NULL AND outcome <> 'running' THEN outcome
              ELSE @outcome
            END,
            error = CASE
              WHEN outcome IS NOT NULL AND outcome <> 'running' THEN error
              ELSE COALESCE(@error, error)
            END,
            updated_at = @now
        WHERE run_id = @run_id`,
      )
      .run({ run_id: runId, outcome, error: error ?? null, now: Date.now() });
  }

  /** Missing the trigger window: falling one skipped run (session_id=null), Not counted run_count. */
  async recordSkippedRun(params: {
    runId: string;
    automationId: string;
    workspaceKey: string;
    scheduledAt: number | null;
    trigger: OrvletAutomationTrigger;
    reason: string;
    skipKind?: OrvletAutomationSkipKind;
  }): Promise<void> {
    await this.ensureReady();
    const now = Date.now();
    this.getDatabase()
      .prepare(
        `INSERT INTO automation_runs (
          run_id, automation_id, workspace_key, scheduled_at, trigger,
          dispatch_status, error, skip_kind, attempts, created_at, updated_at
        ) VALUES (@run_id, @automation_id, @workspace_key, @scheduled_at, @trigger, 'skipped', @reason, @skip_kind, 0, @now, @now)
        ON CONFLICT(run_id) DO UPDATE SET
          dispatch_status = 'skipped', error = excluded.error, skip_kind = excluded.skip_kind, updated_at = excluded.updated_at`,
      )
      .run({
        run_id: params.runId,
        automation_id: params.automationId,
        workspace_key: params.workspaceKey,
        scheduled_at: params.scheduledAt,
        trigger: params.trigger,
        reason: params.reason,
        skip_kind: params.skipKind ?? "asleep",
        now,
      });
  }

  async listRuns(automationId: string, workspaceKey?: string): Promise<OrvletAutomationRun[]> {
    await this.ensureReady();
    const rows = this.getDatabase()
      .prepare(
        `SELECT * FROM automation_runs
        WHERE automation_id = @id
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)
        ORDER BY created_at DESC`,
      )
      .all({
        id: automationId,
        workspace_key: workspaceKey ?? null,
      }) as unknown as AutomationRunRow[];
    const projects = this.listProjectResults(rows.map((row) => row.run_id));
    return rows.map((row) => {
      const run = rowToRun(row);
      const results = projects.get(row.run_id);
      return results ? { ...run, projects: results } : run;
    });
  }

  /** The per-project results of these runs (ledger row 1908), oldest first within a run. */
  private listProjectResults(runIds: string[]): Map<string, OrvletAutomationRunProject[]> {
    const out = new Map<string, OrvletAutomationRunProject[]>();
    if (runIds.length === 0) return out;
    const db = this.getDatabase();
    for (let offset = 0; offset < runIds.length; offset += 500) {
      const slice = runIds.slice(offset, offset + 500);
      const rows = db
        .prepare(
          `SELECT * FROM automation_run_projects WHERE run_id IN (${slice.map(() => "?").join(",")}) ORDER BY rowid`,
        )
        .all(...slice) as unknown as Array<{
        run_id: string;
        project_key: string;
        workspace_path: string;
        workspace_identity: string | null;
        session_id: string | null;
        outcome: string | null;
        error: string | null;
        updated_at: number;
      }>;
      for (const row of rows) {
        const entry: OrvletAutomationRunProject = {
          projectKey: row.project_key,
          workspacePath: row.workspace_path,
          ...(row.workspace_identity ? { workspaceIdentity: row.workspace_identity } : {}),
          ...(row.session_id ? { sessionId: row.session_id } : {}),
          ...(row.outcome ? { outcome: row.outcome as OrvletAutomationRunProject["outcome"] } : {}),
          ...(row.error ? { error: row.error } : {}),
          updatedAt: row.updated_at,
        };
        const list = out.get(row.run_id);
        if (list) list.push(entry);
        else out.set(row.run_id, [entry]);
      }
    }
    return out;
  }

  /** Records (or updates) what one project's task of a run did (ledger row 1908). */
  async setRunProjectResult(params: {
    runId: string;
    project: OrvletAutomationProjectTarget;
    sessionId?: string | null;
    outcome?: OrvletAutomationRunProject["outcome"] | null;
    error?: string | null;
  }): Promise<void> {
    await this.ensureReady();
    const key = params.project.workspaceIdentity?.trim() || params.project.workspacePath;
    this.getDatabase()
      .prepare(
        `INSERT INTO automation_run_projects (
          run_id, project_key, workspace_path, workspace_identity, session_id, outcome, error, updated_at
        ) VALUES (@run_id, @key, @path, @identity, @session_id, @outcome, @error, @now)
        ON CONFLICT(run_id, project_key) DO UPDATE SET
          session_id = COALESCE(@session_id, session_id),
          outcome = CASE
            WHEN @outcome = 'running' AND outcome IS NOT NULL AND outcome <> 'running' THEN outcome
            ELSE COALESCE(@outcome, outcome)
          END,
          error = COALESCE(@error, error),
          updated_at = @now`,
      )
      .run({
        run_id: params.runId,
        key,
        path: params.project.workspacePath,
        identity: params.project.workspaceIdentity?.trim() || null,
        session_id: params.sessionId ?? null,
        outcome: params.outcome ?? null,
        error: params.error ?? null,
        now: Date.now(),
      });
  }

  /**
   * Marks every finished, unarchived run of an automation read in one step (ledger row 1911). A run
   * that is still going is left alone. Returns how many runs changed.
   */
  async markRunsRead(automationId: string, workspaceKey?: string): Promise<number> {
    await this.ensureReady();
    const result = this.getDatabase()
      .prepare(
        `UPDATE automation_runs SET read_at = @now
        WHERE automation_id = @id AND read_at IS NULL AND archived_at IS NULL
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)
          AND (dispatch_status IN ('skipped', 'failed_to_dispatch')
            OR (dispatch_status = 'dispatched' AND outcome IS NOT NULL AND outcome <> 'running'))`,
      )
      .run({ id: automationId, now: Date.now(), workspace_key: workspaceKey ?? null });
    return Number(result.changes ?? 0);
  }

  /**
   * Archives every finished run of an automation in one step (ledger row 1911): they leave the
   * default history and stay readable under "Show archived". Runs still going are not eligible.
   */
  async archiveEligibleRuns(automationId: string, workspaceKey?: string): Promise<number> {
    await this.ensureReady();
    const now = Date.now();
    const result = this.getDatabase()
      .prepare(
        `UPDATE automation_runs SET archived_at = @now, read_at = COALESCE(read_at, @now)
        WHERE automation_id = @id AND archived_at IS NULL
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)
          AND (dispatch_status IN ('skipped', 'failed_to_dispatch')
            OR (dispatch_status = 'dispatched' AND outcome IS NOT NULL AND outcome <> 'running'))`,
      )
      .run({ id: automationId, now, workspace_key: workspaceKey ?? null });
    return Number(result.changes ?? 0);
  }

  /** Brings every archived run of an automation back into the history. */
  async unarchiveRuns(automationId: string, workspaceKey?: string): Promise<number> {
    await this.ensureReady();
    const result = this.getDatabase()
      .prepare(
        `UPDATE automation_runs SET archived_at = NULL
        WHERE automation_id = @id AND archived_at IS NOT NULL
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .run({ id: automationId, workspace_key: workspaceKey ?? null });
    return Number(result.changes ?? 0);
  }

  /** Runs whose task is going now, for the previous-run and concurrency checks (ledger row 1781). */
  async countGoingRuns(automationId?: string): Promise<number> {
    await this.ensureReady();
    const row = this.getDatabase()
      .prepare(
        `SELECT COUNT(*) AS count FROM automation_runs
        WHERE dispatch_status = 'dispatched' AND outcome = 'running'
          AND (@id IS NULL OR automation_id = @id)
          AND updated_at > @since`,
      )
      .get({ id: automationId ?? null, since: Date.now() - GOING_RUN_STALE_MS }) as { count: number | bigint };
    return Number(row.count);
  }

  // ---- Runner runs (specs/runner-scheduled-automations-row1361.md) ----

  /**
   * Admits a runner start: the run must exist, be unsettled (no outcome or `running`), have no
   * runner task and no cancel request. Records the identity before anything is sent. False when the
   * claim is stale or the run is already owned by a runner task.
   */
  async admitRunnerRun(runId: string, runnerIdentity: string): Promise<boolean> {
    await this.ensureReady();
    const result = this.getDatabase()
      .prepare(
        `UPDATE automation_runs
        SET runner_identity = @identity, outcome = 'running', updated_at = @now
        WHERE run_id = @run_id
          AND (outcome IS NULL OR outcome = 'running')
          AND runner_task_id IS NULL AND runner_identity IS NULL AND cancel_requested_at IS NULL`,
      )
      .run({ run_id: runId, identity: runnerIdentity, now: Date.now() });
    return Number(result.changes) === 1;
  }

  /** Records the runner task that owns the run from now on. */
  async recordRunnerTask(runId: string, runnerTaskId: string): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(`UPDATE automation_runs SET runner_task_id = @task, updated_at = @now WHERE run_id = @run_id AND runner_task_id IS NULL`)
      .run({ run_id: runId, task: runnerTaskId, now: Date.now() });
  }

  /** The user's cancel of a running runner run; false when the run is not a running runner run. */
  async requestRunnerCancel(runId: string, workspaceKey?: string): Promise<boolean> {
    await this.ensureReady();
    const result = this.getDatabase()
      .prepare(
        `UPDATE automation_runs SET cancel_requested_at = @now, updated_at = @now
        WHERE run_id = @run_id AND outcome = 'running' AND runner_identity IS NOT NULL AND cancel_requested_at IS NULL
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .run({ run_id: runId, now: Date.now(), workspace_key: workspaceKey ?? null });
    return Number(result.changes) === 1;
  }

  /** Runner runs still recorded as running (restart reconciliation). */
  async listRunningRunnerRuns(): Promise<OrvletAutomationRun[]> {
    await this.ensureReady();
    const rows = this.getDatabase()
      .prepare(`SELECT * FROM automation_runs WHERE outcome = 'running' AND runner_identity IS NOT NULL ORDER BY created_at`)
      .all() as unknown as AutomationRunRow[];
    return rows.map(rowToRun);
  }

  async getRun(runId: string): Promise<OrvletAutomationRun | null> {
    await this.ensureReady();
    const row = this.getDatabase()
      .prepare(`SELECT * FROM automation_runs WHERE run_id = @run_id`)
      .get({ run_id: runId }) as AutomationRunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  async deleteRun(runId: string, workspaceKey?: string): Promise<void> {
    await this.ensureReady();
    const deleted = this.getDatabase()
      .prepare(
        `DELETE FROM automation_runs
        WHERE run_id = @run_id
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .run({ run_id: runId, workspace_key: workspaceKey ?? null });
    if (Number(deleted.changes ?? 0) > 0) {
      this.getDatabase().prepare("DELETE FROM automation_run_projects WHERE run_id = @run_id").run({ run_id: runId });
    }
  }

  /** Retention Strategy: Remove Over maxAgeMs History of run (to prevent unlimited growth). */
  async pruneRuns(maxAgeMs: number): Promise<number> {
    await this.ensureReady();
    const res = this.getDatabase()
      .prepare(`DELETE FROM automation_runs WHERE created_at < ?`)
      .run(Date.now() - maxAgeMs);
    this.getDatabase().exec("DELETE FROM automation_run_projects WHERE run_id NOT IN (SELECT run_id FROM automation_runs)");
    return Number(res.changes ?? 0);
  }

  /** Enabled automations with an event trigger (specs/automation-triggers.md), for the scheduler. */
  async listEventAutomations(): Promise<
    Array<{ automation: OrvletAutomation; eventState: OrvletAutomationEventState; running: boolean }>
  > {
    await this.ensureReady();
    const rows = this.getDatabase()
      .prepare(
        `SELECT * FROM automations
        WHERE enabled = 1 AND event_trigger IS NOT NULL AND lifecycle_status = 'active'
        ORDER BY created_at ASC`,
      )
      .all() as unknown as AutomationRow[];
    return rows.flatMap((row) => {
      const automation = rowToAutomation(row);
      if (!automation.eventTrigger) return [];
      return [
        {
          automation,
          eventState: parseStoredAutomationEventState(row.event_state),
          running: row.running === 1,
        },
      ];
    });
  }

  /** Whether a run of the automation is claimed or running (the single-flight flag); null when deleted. */
  async isClaimed(automationId: string): Promise<boolean | null> {
    await this.ensureReady();
    const row = this.getDatabase()
      .prepare(`SELECT running FROM automations WHERE automation_id = @id`)
      .get({ id: automationId }) as { running: number } | undefined;
    return row ? row.running === 1 : null;
  }

  /** Records the last observed event signature (baseline and dedupe). */
  async setEventState(automationId: string, state: OrvletAutomationEventState): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(`UPDATE automations SET event_state = @event_state WHERE automation_id = @id`)
      .run({ id: automationId, event_state: JSON.stringify(state) });
  }

  /** Current signed queue state, read by its single scheduler owner after an atomic claim. */
  async readEventState(automationId: string): Promise<OrvletAutomationEventState | null> {
    await this.ensureReady();
    const row = this.getRow(automationId);
    return row ? parseStoredAutomationEventState(row.event_state) : null;
  }

  /** A stale ingress/queue writer cannot overwrite an edit, disable or newer persisted delivery. */
  async setGitHubWebhookEventState(
    automation: OrvletAutomation, previousRevision: number, state: OrvletAutomationEventState,
  ): Promise<boolean> {
    await this.ensureReady();
    if (automation.eventTrigger?.kind !== "github-pull-request-webhook" ||
      !Number.isSafeInteger(previousRevision + 1) || state.githubWebhookRevision !== previousRevision + 1) return false;
    const result = this.getDatabase().prepare(`UPDATE automations SET event_state = @state
      WHERE automation_id = @id AND workspace_key = @workspace_key
        AND enabled = 1 AND lifecycle_status = 'active' AND location_kind = 'local'
        AND event_trigger = @trigger
        AND COALESCE(json_extract(event_state, '$.githubWebhookRevision'), 0) = @revision`).run({
      id: automation.automationId, workspace_key: automation.workspaceKey,
      trigger: serializeAutomationEventTrigger(automation.eventTrigger),
      revision: previousRevision, state: JSON.stringify(state),
    });
    return result.changes === 1;
  }

  /** Records an event-source error once per distinct message; null clears it. */
  async setEventError(automationId: string, error: string | null, owner?: GitHubWebhookErrorOwner): Promise<void> {
    const expected = owner && owner.automation.automationId === automationId &&
      owner.automation.eventTrigger?.kind === "github-pull-request-webhook" &&
      Number.isSafeInteger(owner.revision) && owner.revision >= 0 ? {
        id: automationId,
        workspace_key: resolveWorkspaceKey(owner.automation),
        workspace_path: owner.automation.workspacePath,
        workspace_identity: owner.automation.workspaceIdentity ?? null,
        trigger: serializeAutomationEventTrigger(owner.automation.eventTrigger),
        revision: owner.revision,
      } : null;
    await this.ensureReady();
    if (owner) {
      // The final await is over: this entry check and conditional commit are synchronous.
      if (!expected || !owner.isCurrent()) return;
      this.getDatabase().prepare(`UPDATE automations SET last_error = @error
        WHERE automation_id = @id AND workspace_key = @workspace_key
          AND workspace_path = @workspace_path AND workspace_identity IS @workspace_identity
          AND enabled = 1 AND lifecycle_status = 'active' AND location_kind = 'local'
          AND event_trigger = @trigger
          AND COALESCE(json_extract(event_state, '$.githubWebhookRevision'), 0) = @revision
          AND COALESCE(last_error, '') <> COALESCE(@error, '')`).run({ ...expected, error });
      return;
    }
    this.getDatabase()
      .prepare(
        `UPDATE automations SET last_error = @error
        WHERE automation_id = @id AND event_trigger IS NOT NULL
          AND COALESCE(last_error, '') <> COALESCE(@error, '')`,
      )
      .run({ id: automationId, error });
  }

  private writeRow(row: AutomationRow): void {
    this.getDatabase()
      .prepare(
        `UPDATE automations SET
          title = @title, cron_expr = @cron_expr, prompt = @prompt, output_schema = @output_schema, model = @model, provider = @provider,
          model_selection = @model_selection,
          mode = @mode, thought_level = @thought_level,
          recurring = @recurring, max_runs = @max_runs, end_at = @end_at,
          schedule_rule = @schedule_rule,
          schedule_edited_by_user = @schedule_edited_by_user,
          run_budget = @run_budget,
          event_trigger = @event_trigger, event_state = @event_state,
          catch_up_policy = @catch_up_policy, missed_run_at = @missed_run_at,
          rrule = @rrule, extra_projects = @extra_projects, manual_only = @manual_only, base_branch = @base_branch,
          target_task_id = @target_task_id, previous_target_task_id = @previous_target_task_id, target_task_moved_at = @target_task_moved_at,
          context_mode = @context_mode, context_revision = @context_revision,
          next_run_at = @next_run_at, lifecycle_status = @lifecycle_status,
          dispatch_attempts = @dispatch_attempts, retry_at = @retry_at, dispatch_status = @dispatch_status,
          enabled = @enabled, updated_at = @updated_at
        WHERE automation_id = @automation_id`,
      )
      .run({
        automation_id: row.automation_id,
        title: row.title,
        cron_expr: row.cron_expr,
        prompt: row.prompt,
        output_schema: row.output_schema,
        model: row.model,
        provider: row.provider,
        model_selection: row.model_selection,
        mode: row.mode,
        thought_level: row.thought_level,
        recurring: row.recurring,
        max_runs: row.max_runs,
        end_at: row.end_at,
        schedule_rule: row.schedule_rule,
        schedule_edited_by_user: row.schedule_edited_by_user,
        run_budget: row.run_budget ?? null,
        event_trigger: row.event_trigger ?? null,
        event_state: row.event_state ?? null,
        catch_up_policy: row.catch_up_policy ?? null,
        missed_run_at: row.missed_run_at ?? null,
        rrule: row.rrule ?? null,
        extra_projects: row.extra_projects ?? null,
        manual_only: row.manual_only ?? 0,
        base_branch: row.base_branch ?? null,
        target_task_id: row.target_task_id ?? null,
        previous_target_task_id: row.previous_target_task_id ?? null,
        target_task_moved_at: row.target_task_moved_at ?? null,
        context_mode: row.context_mode ?? null,
        context_revision: row.context_revision ?? null,
        next_run_at: row.next_run_at,
        lifecycle_status: row.lifecycle_status,
        dispatch_attempts: row.dispatch_attempts,
        retry_at: row.retry_at,
        dispatch_status: row.dispatch_status,
        enabled: row.enabled,
        updated_at: row.updated_at,
      });
  }
}
