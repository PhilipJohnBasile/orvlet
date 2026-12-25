import { appControlCallerPolicySchema, validateAppControlTargetConfig, type AppControlCallerPolicy } from "@orvlet/shared";
// Row 3176: search, interrupt and config tools (specs/app-control-tools.md, "Task-control tools").
import {
  type AppControlOperation,
  type AppControlTaskSummary,
  type OrvletAppControlResponse,
  type OrvletConfigOption,
  type OrvletTaskMode,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { orvletTaskModeSchema } from "@orvlet/shared/orvlet-task-mode-schema";
import type { AppControlTaskService } from "./appControlHostContext.js";

const DEFAULT_LIMIT = 30;

export async function handleTaskControl(input: {
  callerPolicy?: AppControlCallerPolicy;
  workspace: OrvletWorkspaceRef;
  sessionId: string;
  operation: Extract<AppControlOperation, { kind: "interrupt_task" | "search_tasks" | "set_task_config" }>;
  project: string;
  scope: { workspacePath: string; workspaceIdentity?: string };
  collectTasks(workspace: OrvletWorkspaceRef, sessionId: string, includeArchived: boolean): Promise<AppControlTaskSummary[]>;
  findTask(workspace: OrvletWorkspaceRef, sessionId: string, taskId: string): Promise<AppControlTaskSummary | null>;
  service: AppControlTaskService;
}): Promise<OrvletAppControlResponse> {
  const { workspace, sessionId, operation, project, scope, service } = input;
  if (operation.kind === "interrupt_task") {
    if (operation.taskId === sessionId) {
      return { ok: false, code: "refused", message: "A task cannot interrupt its own run with this tool." };
    }
    const task = await input.findTask(workspace, sessionId, operation.taskId);
    if (!task) return { ok: false, code: "not_found", message: `No task ${operation.taskId} in ${project}.` };
    if (task.archived) return { ok: false, code: "refused", message: `Task ${task.taskId} is archived.` };
    if (!service.stopGeneration) return { ok: false, code: "unavailable", message: "This task service cannot interrupt tasks." };
    await service.stopGeneration({ taskId: task.taskId, ...scope });
    return { ok: true, project, task, message: `Sent an interrupt to task ${task.taskId}. Its task and transcript remain available.` };
  }
  if (operation.kind === "set_task_config") {
    return await handleSetTaskConfig({ ...input, operation });
  }
  const needle = operation.query.trim().toLowerCase();
  const all = await input.collectTasks(workspace, sessionId, operation.includeArchived === true);
  const hits: AppControlTaskSummary[] = [];
  const limit = operation.limit ?? DEFAULT_LIMIT;
  for (const task of all) {
    if (hits.length >= limit) break;
    if (task.title.toLowerCase().includes(needle) || task.branch?.toLowerCase().includes(needle)) {
      hits.push(task);
      continue;
    }
    if (!service.getTaskSnapshot) continue;
    const snapshot = await service.getTaskSnapshot({ taskId: task.taskId, ...scope, messageLimit: 20 }).catch(() => null);
    if (snapshot?.messages.some((message) => message.content.toLowerCase().includes(needle))) hits.push(task);
  }
  return { ok: true, project, message: `${hits.length} task(s) in ${project} match "${operation.query.trim()}":`, tasks: hits };
}

/**
 * Row 3176 (`app_set_task_config`): change another task's model or permission mode through the same
 * task-service calls the composer's controls use. Trusted caller policy and target config options
 * intersect before either setter runs; the answer reports
 * what the task has now, read back after the change.
 */
async function handleSetTaskConfig(input: {
  callerPolicy?: AppControlCallerPolicy;
  workspace: OrvletWorkspaceRef;
  sessionId: string;
  operation: Extract<AppControlOperation, { kind: "set_task_config" }>;
  project: string;
  scope: { workspacePath: string; workspaceIdentity?: string };
  findTask(workspace: OrvletWorkspaceRef, sessionId: string, taskId: string): Promise<AppControlTaskSummary | null>;
  service: AppControlTaskService;
}): Promise<OrvletAppControlResponse> {
  const { workspace, sessionId, operation, project, service } = input;
  if (operation.taskId === sessionId) {
    return {
      ok: false,
      code: "refused",
      message: "A task cannot change its own model or permission mode with this tool; the user changes it from the composer.",
    };
  }
  const task = await input.findTask(workspace, sessionId, operation.taskId);
  if (!task) return { ok: false, code: "not_found", message: `No task ${operation.taskId} in ${project}.` };
  if (task.archived) return { ok: false, code: "refused", message: `Task ${task.taskId} is archived.` };
  if (!service.getTaskConfigOptions || !service.setModel || !service.setConfigOption) {
    return { ok: false, code: "unavailable", message: "This task service cannot change task configs." };
  }
  const policy = appControlCallerPolicySchema.safeParse(input.callerPolicy);
  if (!policy.success) return { ok: false, code: "refused", message: "The trusted caller config policy is unavailable." };
  if (operation.mode !== undefined && !policy.data.modes.includes(operation.mode)) return { ok: false, code: "refused", message: "The requested permission mode exceeds the caller's ceiling." };
  if (operation.model !== undefined) {
    const wanted = operation.model;
    const allowed = policy.data.models.find((model) => model.providerId === wanted.providerId && model.modelId === wanted.modelId);
    if (!allowed || (wanted.reasoningLevel !== undefined && !allowed.reasoningLevels.includes(wanted.reasoningLevel))) return { ok: false, code: "refused", message: "The requested model or reasoning level exceeds the caller's ceiling." };
  }
  const configOptions = await service.getTaskConfigOptions({ taskId: task.taskId });
  const invalid = validateAppControlTargetConfig({ taskId: task.taskId, options: configOptions, model: operation.model, mode: operation.mode });
  if (invalid) return { ok: false, code: "refused", message: invalid };

  // Both authority checks and the complete target preflight passed before either mutation.
  let appliedModel: { providerId: string; modelId: string; reasoningLevel?: string } | undefined;
  if (operation.model !== undefined) {
    // Same task-scoped trace idiom the bridge's config worker uses.
    const traceId = `session-${task.taskId}`;
    await service.setModel({
      taskId: task.taskId,
      traceId,
      modelSelection: {
        providerId: operation.model.providerId,
        modelId: operation.model.modelId,
        ...(operation.model.reasoningLevel !== undefined ? { options: { reasoningLevel: operation.model.reasoningLevel } } : {}),
      },
    });
    const now = (await service.getTaskModelSelection?.({ taskId: task.taskId })) ?? null;
    appliedModel = {
      providerId: now?.providerId ?? operation.model.providerId,
      modelId: now?.modelId ?? operation.model.modelId,
      ...(now?.options?.reasoningLevel !== undefined
        ? { reasoningLevel: now.options.reasoningLevel }
        : operation.model.reasoningLevel !== undefined
          ? { reasoningLevel: operation.model.reasoningLevel }
          : {}),
    };
  }

  let appliedMode: OrvletTaskMode | undefined;
  if (operation.mode !== undefined) {
    const after = await service.setConfigOption({
      taskId: task.taskId,
      traceId: `session-${task.taskId}`,
      configId: "mode",
      value: operation.mode,
    });
    const current = currentModeOf(after);
    appliedMode = current ?? operation.mode;
  }

  const parts: string[] = [];
  if (appliedModel !== undefined) {
    parts.push(`model ${appliedModel.providerId}/${appliedModel.modelId}${appliedModel.reasoningLevel !== undefined ? ` (${appliedModel.reasoningLevel})` : ""}`);
  }
  if (appliedMode !== undefined) parts.push(`permission mode ${appliedMode}`);
  return {
    ok: true,
    project,
    task,
    ...(appliedModel !== undefined ? { taskModel: appliedModel } : {}),
    ...(appliedMode !== undefined ? { taskMode: appliedMode } : {}),
    message: `Task ${task.taskId} now uses ${parts.join(" and ")}.`,
  };
}

function currentModeOf(configOptions: OrvletConfigOption[]): OrvletTaskMode | undefined {
  const value = configOptions.find((option) => option.id === "mode")?.currentValue;
  const parsed = typeof value === "string" ? orvletTaskModeSchema.safeParse(value) : null;
  return parsed?.success ? parsed.data : undefined;
}
