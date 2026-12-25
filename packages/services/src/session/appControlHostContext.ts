import type {
  AppControlTaskSummary,
  OrvletTaskMeta,
  OrvletWorkspaceRef,
} from "@orvlet/shared";
import type { IOrvletTaskService } from "./orvletTaskService.js";

export type AppControlTaskService = Pick<
  IOrvletTaskService,
  | "listTasks"
  | "listPinnedTasks"
  | "listArchivedTasks"
  | "createTask"
  | "renameTask"
  | "setTaskTags"
  | "setTaskPinned"
  | "archiveTask"
  | "setTaskCompleted"
  | "recordAppControlWorkerGate"
  | "completeAppControlWorker"
  | "unarchiveTask"
  | "sendPrompt"
  | "deleteTask"
> &
  Partial<Pick<
    IOrvletTaskService,
    | "startAppControlWorker"
    | "getCrossSessionMessagePolicy"
    | "setCrossSessionMessagePolicy"
    | "listPendingCrossSessionMessages"
    | "deliverCrossSessionMessage"
    | "resolvePendingCrossSessionMessage"
    | "waitForCrossSessionTaskIdle"
    | "getTaskConfigOptions"
    | "getTaskModelSelection"
    | "setModel"
    | "setConfigOption"
    | "getTaskSnapshot"
    | "stopGeneration"
  >>;

export function workspaceKeyOf(scope: { workspacePath: string; workspaceIdentity?: string }): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath;
}

export function scopeOf(workspace: OrvletWorkspaceRef): { workspacePath: string; workspaceIdentity?: string } {
  const identity = workspace.workspaceIdentity?.trim();
  return { workspacePath: workspace.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) };
}

export function summarizeAppControlTask(
  meta: OrvletTaskMeta,
  flags: { pinned: boolean; archived: boolean },
  sessionId: string,
): AppControlTaskSummary {
  const pending = pendingSummaryOf(meta);
  return {
    taskId: meta.taskId,
    title: meta.title ?? "",
    pinned: flags.pinned,
    archived: flags.archived,
    ...(meta.status ? { status: String(meta.status) } : {}),
    ...(meta.gitBranch ? { branch: meta.gitBranch } : {}),
    ...(typeof meta.updatedAt === "number" ? { updatedAt: meta.updatedAt } : {}),
    current: meta.taskId === sessionId,
    ...(pending !== undefined ? { pending } : {}),
    ...(meta.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
  };
}

/**
 * Row 3176 (specs/app-control-tools.md, "Task-control tools"): the thin read of a task's pending
 * approval or question. The Host only knows what the sessions index carries — which kind of wait
 * this is and, when present, the tool the approval is for. That is the ceiling; the user answers
 * in the task's own window.
 */
export function pendingSummaryOf(meta: OrvletTaskMeta): AppControlTaskSummary["pending"] {
  const pending = meta.pendingInteraction;
  if (!pending) return undefined;
  const toolName = pending.toolName?.trim();
  return { kind: pending.kind, ...(toolName ? { toolName } : {}) };
}

export function createAppControlTaskContext(tasks: () => AppControlTaskService) {
  async function collectTasks(
    workspace: OrvletWorkspaceRef,
    sessionId: string,
    includeArchived: boolean,
  ): Promise<AppControlTaskSummary[]> {
    const scope = scopeOf(workspace);
    const service = tasks();
    const [open, pinned, archived] = await Promise.all([
      service.listTasks(scope),
      service.listPinnedTasks(scope),
      includeArchived ? service.listArchivedTasks(scope) : Promise.resolve([] as OrvletTaskMeta[]),
    ]);
    const byId = new Map<string, AppControlTaskSummary>();
    const key = workspaceKeyOf(scope);
    const add = (items: OrvletTaskMeta[], flags: { pinned: boolean; archived: boolean }) => {
      for (const meta of items) {
        // A same-path task with another remote identity never matches.
        if (workspaceKeyOf(meta) !== key || byId.has(meta.taskId)) continue;
        byId.set(meta.taskId, summarizeAppControlTask(meta, flags, sessionId));
      }
    };
    add(pinned, { pinned: true, archived: false });
    add(open, { pinned: false, archived: false });
    add(archived, { pinned: false, archived: true });
    return [...byId.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  async function findTask(
    workspace: OrvletWorkspaceRef,
    sessionId: string,
    taskId: string,
  ): Promise<AppControlTaskSummary | null> {
    const available = await collectTasks(workspace, sessionId, true);
    return available.find((task) => task.taskId === taskId) ?? null;
  }

  return { collectTasks, findTask };
}
