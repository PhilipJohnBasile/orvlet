// Event-trigger rules for the automation service (specs/automation-triggers.md).
import {
  automationTriggerForcesAskMode,
  InvalidAutomationEventTriggerError,
  isRemoteWorkspaceIdentity,
  normalizeAutomationEventTrigger,
  type OrvletAutomation,
  type OrvletAutomationCreateParams,
  type OrvletAutomationEventTrigger,
  type OrvletAutomationLifecycleStatus,
  type OrvletAutomationUpdateParams,
} from "@orvlet/shared";
import { isValidCronExpr } from "#src/session/automationCronValidation.js";

/** Event triggers watch local folders and the local checkout's pull request (specs/automation-triggers.md). */
export function normalizeEventTriggerForWorkspace(
  trigger: unknown,
  workspace: { workspaceIdentity?: string },
): OrvletAutomationEventTrigger {
  if (workspace.workspaceIdentity && isRemoteWorkspaceIdentity(workspace.workspaceIdentity)) {
    throw new InvalidAutomationEventTriggerError("Event triggers are available for local projects.");
  }
  return normalizeAutomationEventTrigger(trigger);
}

/** Schedule fields an event-triggered automation never uses. */
const EVENT_TRIGGER_SCHEDULE_RESET = {
  cronExpr: "",
  scheduleRule: null,
  recurring: true,
  maxRuns: null,
  endAt: null,
} as const;

/**
 * Update for an automation that has, or gets, an event trigger: only title, prompt, model, mode,
 * budget and the trigger change; the schedule stays empty. Returns null for schedule updates.
 */
export function buildEventTriggerUpdate(
  existing: OrvletAutomation,
  params: OrvletAutomationUpdateParams,
): {
  params: OrvletAutomationUpdateParams;
  options: { nextRunAt: null; resetRetry: true; lifecycleStatus?: OrvletAutomationLifecycleStatus };
} | null {
  if (params.eventTrigger === null) {
    const cronExpr = params.cronExpr ?? existing.cronExpr;
    if (!isValidCronExpr(cronExpr)) {
      throw new InvalidAutomationEventTriggerError(
        "Choose a schedule (a valid cron expression) before switching away from the event trigger.",
      );
    }
    return null;
  }
  if (!params.eventTrigger && !(existing.eventTrigger && params.eventTrigger === undefined)) return null;
  const eventTrigger = params.eventTrigger
    ? normalizeEventTriggerForWorkspace(params.eventTrigger, existing)
    : undefined;
  const forcedAsk = automationTriggerForcesAskMode((eventTrigger ?? existing.eventTrigger)?.kind);
  return {
    params: {
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
      ...(params.modelSelection !== undefined ? { modelSelection: params.modelSelection } : {}),
      // Runs that react to outside text always use Ask before changes (specs/automation-triggers.md).
      ...(forcedAsk
        ? { mode: COMMENT_COMMAND_TASK_MODE }
        : params.mode !== undefined
          ? { mode: params.mode }
          : {}),
      ...(params.budget !== undefined ? { budget: params.budget } : {}),
      ...(eventTrigger ? { eventTrigger } : {}),
      ...EVENT_TRIGGER_SCHEDULE_RESET,
    },
    options: {
      nextRunAt: null,
      resetRetry: true,
      ...(existing.lifecycleStatus === "completed" || existing.lifecycleStatus === "failed"
        ? { lifecycleStatus: "active" as const }
        : {}),
    },
  };
}

/** Create parameters for an event-triggered automation, or null for a scheduled one. */
export function buildEventTriggerCreate(
  params: OrvletAutomationCreateParams,
): OrvletAutomationCreateParams | null {
  if (!params.eventTrigger) return null;
  const eventTrigger = normalizeEventTriggerForWorkspace(params.eventTrigger, params);
  const {
    relativeDelayMinutes: _relativeDelayMinutes,
    intervalUnit: _intervalUnit,
    interval: _interval,
    scheduleRule: _scheduleRule,
    maxRuns: _maxRuns,
    endAt: _endAt,
    ...rest
  } = params;
  const base: OrvletAutomationCreateParams = { ...rest, eventTrigger, cronExpr: "", recurring: true };
  if (!automationTriggerForcesAskMode(eventTrigger.kind)) return base;
  // Every such event starts a new task in Ask before changes; a linked task is never reused.
  const { targetTaskId: _targetTaskId, ...withoutTarget } = base;
  return { ...withoutTarget, mode: COMMENT_COMMAND_TASK_MODE };
}

/** Tasks started from comments, pull requests, watcher reports and webhooks run in Ask before changes. */
export const COMMENT_COMMAND_TASK_MODE = "build" as const;
