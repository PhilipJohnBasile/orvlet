import { stat } from "node:fs/promises";
import type { AutomationContextMode } from "@orvlet/shared/automation-types";
import type { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import {
  DOT_RESEARCH_AGENT_PROFILE_ID,
  DOT_RESEARCH_DEFER_MS,
  dotResearchBlockReason,
  dotResearchUserActiveReason,
  type DotUserActivity,
  type ParseDotSettingsResult,
} from "@orvlet/shared/dots";
import { formatModelPickerValue, type ModelSelection } from "@orvlet/shared/model-selection";
import {
  idleTaskRecheckAt,
  idleTaskWaitReason,
  idleTaskWindowEndAt,
  type IdleTaskConditions,
  type IdleTaskSignals,
} from "@orvlet/shared/idle-time-tasks";
import type { OrvletTaskMode, TraceId } from "@orvlet/shared/orvlet-task-types-core";

type CronRunTaskService = Pick<
  IOrvletTaskService,
  "createTask" | "resumeTask" | "setAutomationSessionConfig" | "setConfigOption" | "sendPrompt"
>;

/**
 * Chooses the task a scheduled or manual automation run delivers its prompt into
 * (specs/scheduled-tasks.md). An automation bound to an existing task (`targetTaskId`) resumes that
 * task and applies the run's model, thinking level and mode to it; it never creates a task. An
 * unbound automation starts a new task in the automation's workspace. An automation with an agent
 * profile (specs/dots.md) always starts a new task with that profile; a bound task cannot take one.
 */
export async function openCronRunTask(params: {
  orvletTaskService: CronRunTaskService;
  automationId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  targetTaskId?: string;
  contextMode?: AutomationContextMode;
  mode?: OrvletTaskMode;
  traceId: TraceId;
  modelSelection: ModelSelection;
  /** The stored automation's main-agent profile (read from the database, not the request). */
  agentProfile?: string;
  /**
   * The Host verified that `targetTaskId` is one of the bot's research tasks
   * (`checkDotResearchFollowUpTarget`); only then may a dot-research run continue an existing task.
   */
  researchFollowUpVerified?: boolean;
}): Promise<{ taskId: string; existing: boolean }> {
  const model = formatModelPickerValue(params.modelSelection);
  const thoughtLevel = params.modelSelection.options?.reasoningLevel;
  const followUp = params.researchFollowUpVerified === true && params.agentProfile === DOT_RESEARCH_AGENT_PROFILE_ID;
  if (params.agentProfile && params.targetTaskId && !followUp) {
    throw new CronRunPermanentSetupError("invalid_setup", "An automation with an agent profile cannot run in an existing task.");
  }
  if (!params.targetTaskId) {
    const created = await params.orvletTaskService.createTask({
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
      model,
      mode: params.mode,
      thoughtLevel,
      automationId: params.automationId,
      ...(params.agentProfile ? { agentProfile: params.agentProfile } : {}),
    });
    return { taskId: created.taskId, existing: false };
  }
  // A bound task may be inactive after an app restart or a workspace switch; resume it first.
  try {
    await params.orvletTaskService.resumeTask({
      taskId: params.targetTaskId,
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
      model,
      thoughtLevel,
      automationId: params.automationId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/sessionNotFound|not found|deleted|no longer exists|unknown session/iu.test(message)) {
      throw new CronRunPermanentSetupError(
        "invalid_session",
        `Scheduled automation target session ${params.targetTaskId} is unavailable: ${message}`,
      );
    }
    throw error;
  }
  await applyCronRunConfigToExistingTask({
    orvletTaskService: params.orvletTaskService,
    taskId: params.targetTaskId,
    traceId: params.traceId,
    modelSelection: params.modelSelection,
    mode: params.mode,
  });
  return { taskId: params.targetTaskId, existing: true };
}

/**
 * The agent profile of an automation's runs, read again from the database at dispatch
 * (specs/dots.md). A run never trusts the scheduler request for it, and a stored automation that
 * cannot be found fails the run instead of running it without its profile.
 */
export async function readCronRunAgentProfile(
  repo: { get(automationId: string, workspaceKey?: string): Promise<{ agentProfile?: string } | null> },
  automationId: string,
  workspaceKey: string,
): Promise<string | undefined> {
  return (await readCronRunStoredBinding(repo, automationId, workspaceKey)).agentProfile;
}

/** The stored automation's profile and bound task, read again at dispatch. */
export async function readCronRunStoredBinding(
  repo: { get(automationId: string, workspaceKey?: string): Promise<{ agentProfile?: string; targetTaskId?: string; baseBranch?: string; contextMode?: AutomationContextMode; contextRevision?: string } | null> },
  automationId: string,
  workspaceKey: string,
): Promise<{ agentProfile?: string; targetTaskId?: string; baseBranch?: string; contextMode?: AutomationContextMode; contextRevision?: string }> {
  const stored = await repo.get(automationId, workspaceKey);
  if (!stored) throw new CronRunPermanentSetupError("invalid_setup", "The automation no longer exists.");
  return {
    contextMode: stored.contextMode,
    contextRevision: stored.contextRevision,
    ...(stored.agentProfile ? { agentProfile: stored.agentProfile } : {}),
    ...(stored.targetTaskId ? { targetTaskId: stored.targetTaskId } : {}),
    ...(stored.baseBranch ? { baseBranch: stored.baseBranch } : {}),
  };
}

/**
 * The folder a run with a base branch starts in (specs/scheduled-tasks.md, "Base branch"): a new worktree
 * of the project's repository made from the branch. The project folder is never used as a fallback: a
 * missing branch or a non-Git project throws, so the run fails to dispatch with the reason.
 */
export async function prepareBaseBranchRunWorkspace(params: {
  baseBranch: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  createWorktree: (request: { workspacePath: string; workspaceIdentity?: string; title: string; baseRef: string; createdBy: "user"; copyIncludedFiles: true }) => Promise<{ worktreePath: string }>;
}): Promise<string> {
  const identity = params.workspaceIdentity?.trim();
  if (identity && identity !== params.workspacePath) {
    throw new Error("A base branch is available for local projects only.");
  }
  try {
    const created = await params.createWorktree({
      workspacePath: params.workspacePath,
      ...(identity ? { workspaceIdentity: identity } : {}),
      title: `Scheduled: ${params.title}`.slice(0, 120),
      baseRef: params.baseBranch,
      createdBy: "user",
      copyIncludedFiles: true,
    });
    return created.worktreePath;
  } catch (error) {
    throw new Error(`The base branch ${params.baseBranch} could not be checked out into a worktree: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export const DOT_FOLLOW_UP_TARGET_ERROR = "A research follow-up can only run in one of your bot's research chats.";

/**
 * A bot research follow-up (specs/dots.md, "Follow-ups in a research chat"): a dot-research run
 * bound to an existing task. The stored binding must match the request, and the task must be a
 * session started by the bot's research automation, so its stored profile is the read-only research
 * profile. Returns whether the run is a verified follow-up.
 */
export async function checkDotResearchFollowUpTarget(params: {
  agentProfile: string | undefined;
  storedTargetTaskId: string | undefined;
  requestTargetTaskId: string | undefined;
  isResearchRunTask: (taskId: string) => Promise<boolean>;
}): Promise<boolean> {
  if (params.agentProfile !== DOT_RESEARCH_AGENT_PROFILE_ID) return false;
  if (!params.storedTargetTaskId && !params.requestTargetTaskId) return false;
  if (params.storedTargetTaskId !== params.requestTargetTaskId) {
    throw new Error("The follow-up's task does not match the stored automation.");
  }
  if (!(await params.isResearchRunTask(params.storedTargetTaskId!))) throw new Error(DOT_FOLLOW_UP_TARGET_ERROR);
  return true;
}

/**
 * A dot-research run whose dot is missing, unreadable, off, paused or has research off turns its
 * automation off and fails with the reason, instead of being retried (specs/dots.md).
 */
export async function checkDotResearchRunnable(params: {
  agentProfile: string | undefined;
  loadDot: () => Promise<ParseDotSettingsResult>;
  disableAutomation: () => Promise<void>;
  /** Scheduled runs only: Main's local activity signals (specs/dots.md, "Only while you are away"). */
  userActivity?: DotUserActivity;
  now?: number;
}): Promise<void> {
  if (params.agentProfile !== DOT_RESEARCH_AGENT_PROFILE_ID) return;
  const loaded = await params.loadDot();
  const reason = dotResearchBlockReason(loaded);
  if (reason) {
    await params.disableAutomation();
    throw new Error(`${reason} The research automation was turned off.`);
  }
  if (!params.userActivity || !loaded.ok || !loaded.settings) return;
  const waiting = dotResearchUserActiveReason(loaded.settings.research, params.userActivity);
  if (waiting) throw new DotResearchDeferredError(waiting, (params.now ?? Date.now()) + DOT_RESEARCH_DEFER_MS);
}

export type CronRunPermanentSetupReason = "invalid_session" | "invalid_directory" | "invalid_setup";

/**
 * Unrecoverable automation setup failure (row #3402): missing/non-directory local workspace,
 * deleted/missing bound originating session, or invalid automation setup. The scheduler pauses only
 * this automation (`failureKind: "permanent"`), while transient errors and failed runs stay on schedule.
 */
export class CronRunPermanentSetupError extends Error {
  constructor(
    readonly reason: CronRunPermanentSetupReason,
    message: string,
  ) {
    super(message);
    this.name = "CronRunPermanentSetupError";
  }
}

/** Verifies a local automation workspace directory exists and is a directory before dispatching. */
export async function checkCronWorkspaceDirectory(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  statPath?: (path: string) => Promise<{ isDirectory(): boolean }>;
}): Promise<void> {
  const identity = params.workspaceIdentity?.trim();
  if (identity && identity !== params.workspacePath) return;
  const checkStat = params.statPath ?? ((p: string) => stat(p));
  try {
    const info = await checkStat(params.workspacePath);
    if (!info.isDirectory()) {
      throw new CronRunPermanentSetupError(
        "invalid_directory",
        `Scheduled automation workspace is not a directory: ${params.workspacePath}`,
      );
    }
  } catch (error) {
    if (error instanceof CronRunPermanentSetupError) throw error;
    throw new CronRunPermanentSetupError(
      "invalid_directory",
      `Scheduled automation workspace directory does not exist: ${params.workspacePath}`,
    );
  }
}

/**
 * A scheduled run the Host did not start yet: no outcome is recorded and the scheduler tries again
 * at retryAt (`failureKind: "deferred"`). The message is the reason the run waits.
 */
export class CronRunDeferredError extends Error {
  constructor(
    message: string,
    readonly retryAt: number,
  ) {
    super(message);
    this.name = "CronRunDeferredError";
  }
}

/** A scheduled research run waits for the user to be away; the scheduler tries again at retryAt. */
export class DotResearchDeferredError extends CronRunDeferredError {
  constructor(message: string, retryAt: number) {
    super(message, retryAt);
    this.name = "DotResearchDeferredError";
  }
}

/**
 * Admission of an idle-time task (specs/idle-time-tasks.md), from the stored conditions and Main's
 * local signals. Only a scheduled run is checked (a manual run is the user's explicit choice); a
 * missing signal or unreadable conditions always wait.
 */
export function checkIdleTaskRunnable(params: {
  idleConditions: IdleTaskConditions | "unreadable" | undefined;
  trigger: "schedule" | "manual";
  userActivity: IdleTaskSignals | undefined;
  now?: number;
}): void {
  if (params.idleConditions === undefined || params.trigger !== "schedule") return;
  const now = new Date(params.now ?? Date.now());
  const reason = idleTaskWaitReason(params.idleConditions, params.userActivity, now);
  if (reason) throw new CronRunDeferredError(reason, idleTaskRecheckAt(params.idleConditions, now));
}

/** When a started idle-time run is stopped (end of its allowed hours), or undefined. */
export function idleTaskRunStopAt(idleConditions: IdleTaskConditions | "unreadable" | undefined, now = Date.now()): number | undefined {
  if (!idleConditions || idleConditions === "unreadable" || !idleConditions.stopAtWindowEnd) return undefined;
  return idleTaskWindowEndAt(idleConditions, new Date(now)) ?? undefined;
}

/**
 * Opens the run's task (`openCronRunTask`), lets the caller start tracking the run's outcome for
 * that task, then sends the automation prompt into it under the run's trace ID.
 */
export async function deliverCronRunPrompt(
  params: Parameters<typeof openCronRunTask>[0] & {
    prompt: string;
    outputSchema?: Record<string, unknown>;
    onTaskReady?: (task: { taskId: string; existing: boolean }) => void;
  },
): Promise<{ taskId: string; existing: boolean }> {
  if (params.contextMode && params.contextMode !== "new-task-every-run") throw new Error("Stable scheduled context requires durable operation delivery.");
  const task = await openCronRunTask(params);
  params.onTaskReady?.(task);
  await params.orvletTaskService.sendPrompt({
    taskId: task.taskId,
    traceId: params.traceId,
    content: params.prompt,
    ...(params.outputSchema ? { outputSchema: params.outputSchema } : {}),
    clientMode: "desktop-continuous",
    automationId: params.automationId,
  });
  return task;
}

async function applyCronRunConfigToExistingTask(params: {
  orvletTaskService: CronRunTaskService;
  taskId: string;
  traceId: TraceId;
  modelSelection?: ModelSelection;
  mode?: string;
}): Promise<void> {
  let thoughtAppliedWithModel = false;
  let modeAppliedWithModel = false;
  if (params.modelSelection) {
    await params.orvletTaskService.setAutomationSessionConfig({
      taskId: params.taskId,
      traceId: params.traceId,
      modelSelection: params.modelSelection,
      thoughtLevel: params.modelSelection.options?.reasoningLevel,
      mode: params.mode?.trim() as OrvletTaskMode | undefined,
    });
    thoughtAppliedWithModel = true;
    modeAppliedWithModel = true;
  }
  if (!modeAppliedWithModel && params.mode?.trim()) {
    await params.orvletTaskService.setConfigOption({
      taskId: params.taskId,
      traceId: params.traceId,
      configId: "mode",
      value: params.mode.trim(),
    });
  }
  if (!thoughtAppliedWithModel && params.modelSelection?.options?.reasoningLevel) {
    await params.orvletTaskService.setConfigOption({
      taskId: params.taskId,
      traceId: params.traceId,
      configId: "thought_level",
      value: params.modelSelection.options.reasoningLevel,
    });
  }
}
