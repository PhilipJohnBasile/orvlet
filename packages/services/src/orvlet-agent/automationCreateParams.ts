import type { OrvletAutomationCreateParams, OrvletTaskMode } from "@orvlet/shared";
import type { OrvletAgentCreateAutomationParams } from "./orvletAgentPluginParams.js";

/** The agent service's create request as AutomationService create params (explicit fields only). */
export function toAutomationCreateParams(
  params: OrvletAgentCreateAutomationParams,
): OrvletAutomationCreateParams {
  return {
    contextMode: params.contextMode,
    title: params.title,
    cronExpr: params.cronExpr,
    relativeDelayMinutes: params.relativeDelayMinutes,
    prompt: params.prompt,
    outputSchema: params.outputSchema,
    modelSelection: params.modelSelection,
    mode: params.mode as OrvletTaskMode | undefined,
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity,
    recurring: params.recurring ?? true,
    maxRuns: params.maxRuns,
    endAt: params.endAt,
    scheduleRule: params.scheduleRule,
    ...(params.budget ? { budget: params.budget } : {}),
    ...(params.eventTrigger ? { eventTrigger: params.eventTrigger } : {}),
    ...(params.catchUpPolicy ? { catchUpPolicy: params.catchUpPolicy } : {}),
    // The user's explicit choice of a runner; it grants nothing (specs/runner-scheduled-automations-row1361.md).
    ...(params.executionTarget ? { executionTarget: params.executionTarget } : {}),
    // The user's idle-time task from the Automations page (specs/idle-time-tasks.md); validated by the repository.
    ...(params.idleConditions ? { idleConditions: params.idleConditions } : {}),
    // No agentProfile: this path is reachable from the renderer over RPC; only Host code sets a
    // profile, through the internal port (specs/dots.md).
    ...(params.rrule ? { rrule: params.rrule } : {}),
    ...(params.extraProjects && params.extraProjects.length > 0 ? { extraProjects: params.extraProjects } : {}),
    ...(params.manualOnly ? { manualOnly: true } : {}),
    ...(params.baseBranch ? { baseBranch: params.baseBranch } : {}),
    ...(params.intervalUnit !== undefined && params.interval !== undefined
      ? { intervalUnit: params.intervalUnit, interval: params.interval }
      : {}),
  };
}
