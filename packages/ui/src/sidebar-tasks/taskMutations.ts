// Task mutations for bulk actions, undo and reopen (specs/sidebar-organization.md). Each call goes
// through the task's own workspace services (remote identity and session preserved) and then
// applies the same renderer cache updates the single-row sidebar paths apply.
import { deleteTaskRecoverably, type DeleteMode } from "@/lib/recoverableTaskDelete.js";
import type { IServiceAccessor, OrvletTaskBulkMoveResult } from "@orvlet/services";
import type { IPlatformService, OrvletTaskMeta } from "@orvlet/shared";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { removeTaskFromTaskCaches } from "@/lib/taskListMetaSync.js";
import { changeTaskReadReceipt } from "@/lib/taskReadReceiptClient.js";
import { resolveWorkspaceServices } from "@/lib/workspaceServiceResolver.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { useRemotePinnedTaskStore } from "@/store/remotePinnedTaskStore.js";
import { useRemoteTimelineTaskStore } from "@/store/remoteTimelineTaskStore.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import {
  applyTaskQueryCacheMutation,
  reconcileTaskQueryCacheUnread,
  rollbackTaskQueryCacheUnread,
  setTaskQueryCacheUnreadOverlay,
  useTaskQueryCacheStore,
} from "@/store/taskQueryCacheStore.js";
import { bumpTaskListMembershipVersion } from "@/v4/taskListMembershipVersion.js";
import { resumeWorkspaceKey, useResumeAtResetStore } from "@/sidebar-tasks/resumeAtResetStore.js";
import { useTaskDecorationsStore } from "@/sidebar-tasks/taskDecorations.js";
import { useTaskRestStore } from "@/sidebar-tasks/taskRest.js";

export interface TaskMutationTarget {
  task: OrvletTaskMeta;
  remoteSessionId?: string;
  pinned?: boolean;
}

export class TaskWorkspaceUnavailableError extends Error {
  constructor() {
    super("The task's workspace is not connected.");
    this.name = "TaskWorkspaceUnavailableError";
  }
}

/** The services of the task's own workspace; a disconnected remote workspace has none. */
export function resolveTaskServices(
  target: TaskMutationTarget,
  baseServices: IServiceAccessor,
): IServiceAccessor {
  const resolved = resolveWorkspaceServices(
    {
      workspacePath: target.task.workspacePath,
      ...(target.task.workspaceIdentity?.trim()
        ? { workspaceIdentity: target.task.workspaceIdentity }
        : {}),
      ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
    },
    baseServices,
    useRemoteWorkspaceSessionStore.getState(),
  );
  if (!resolved) throw new TaskWorkspaceUnavailableError();
  return resolved.services;
}

function scope(task: OrvletTaskMeta) {
  return {
    taskId: task.taskId,
    workspacePath: task.workspacePath,
    ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
  };
}

export async function archiveTaskTarget(
  target: TaskMutationTarget,
  baseServices: IServiceAccessor,
): Promise<OrvletTaskMeta> {
  const { task } = target;
  const meta = await resolveTaskServices(target, baseServices).orvletTaskService.archiveTask(scope(task));
  useResumeAtResetStore.getState().cancel(resumeWorkspaceKey(task.workspacePath, task.workspaceIdentity), task.taskId);
  useOrvletSessionStore.getState().removeTaskState(task.workspacePath, task.taskId, task.workspaceIdentity);
  if (task.workspaceIdentity) {
    useRemoteTimelineTaskStore.getState().removeTask(task.workspacePath, task.taskId, task.workspaceIdentity);
    useRemotePinnedTaskStore.getState().removeTask(task.workspacePath, task.taskId, task.workspaceIdentity);
  }
  applyTaskQueryCacheMutation({
    previousTask: task,
    nextTask: meta,
    previousState: { pinned: false, archived: false },
    nextState: { pinned: false, archived: true },
  });
  return meta;
}

export async function unarchiveTaskTarget(
  target: TaskMutationTarget,
  baseServices: IServiceAccessor,
): Promise<OrvletTaskMeta> {
  const { task } = target;
  const meta = await resolveTaskServices(target, baseServices).orvletTaskService.unarchiveTask(scope(task));
  if (task.workspaceIdentity) {
    useRemoteTimelineTaskStore.getState().upsertTask(meta);
  }
  applyTaskQueryCacheMutation({
    previousTask: task,
    nextTask: meta,
    previousState: { pinned: false, archived: true },
    nextState: { pinned: false, archived: false },
  });
  return meta;
}

export async function setTaskTargetPinned(
  target: TaskMutationTarget,
  pinned: boolean,
  baseServices: IServiceAccessor,
): Promise<OrvletTaskMeta> {
  const { task } = target;
  const meta = await resolveTaskServices(target, baseServices).orvletTaskService.setTaskPinned({
    ...scope(task),
    pinned,
  });
  if (task.workspaceIdentity) {
    if (pinned) {
      useRemotePinnedTaskStore.getState().upsertTask(meta);
      useRemoteTimelineTaskStore.getState().removeTask(task.workspacePath, task.taskId, task.workspaceIdentity);
    } else {
      useRemotePinnedTaskStore.getState().removeTask(task.workspacePath, task.taskId, task.workspaceIdentity);
      useRemoteTimelineTaskStore.getState().upsertTask(meta);
    }
  }
  applyTaskQueryCacheMutation({
    previousTask: task,
    nextTask: meta,
    previousState: { pinned: !pinned, archived: false },
    nextState: { pinned, archived: false },
  });
  return meta;
}

/** Nests tasks under other tasks and orders siblings (specs/nested-sessions-hierarchy.md, "Moving and ordering"). */
export async function setTaskTargetTree(
  target: TaskMutationTarget,
  updates: ReadonlyArray<{ taskId: string; parentTaskId: string | null; siblingOrder: number; parentWorkspace?: { workspacePath: string; workspaceIdentity?: string } }>,
  baseServices: IServiceAccessor,
  previousTasks: ReadonlyMap<string, OrvletTaskMeta>,
): Promise<OrvletTaskMeta[]> {
  const { task } = target;
  const metas = await resolveTaskServices(target, baseServices).orvletTaskService.setTaskTree({
    workspacePath: task.workspacePath,
    ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
    updates,
  });
  for (const meta of metas) {
    useOrvletSessionStore.getState().upsertOptimisticTaskListItem(task.workspacePath, meta, task.workspaceIdentity);
    if (task.workspaceIdentity) useRemoteTimelineTaskStore.getState().upsertTask(meta);
    applyTaskQueryCacheMutation({
      previousTask: previousTasks.get(meta.taskId) ?? meta,
      nextTask: meta,
      previousState: { pinned: false, archived: false },
      nextState: { pinned: false, archived: false },
    });
  }
  // The list reads the task index again, so the active task's live row cannot keep its old parent.
  bumpTaskListMembershipVersion();
  return metas;
}

export async function renameTaskTarget(
  target: TaskMutationTarget,
  title: string,
  baseServices: IServiceAccessor,
): Promise<OrvletTaskMeta> {
  const { task } = target;
  const meta = await resolveTaskServices(target, baseServices).orvletTaskService.renameTask({
    ...scope(task),
    title,
  });
  useOrvletSessionStore.getState().upsertOptimisticTaskListItem(task.workspacePath, meta, task.workspaceIdentity);
  if (task.workspaceIdentity) {
    useRemoteTimelineTaskStore.getState().upsertTask(meta);
  }
  applyTaskQueryCacheMutation({
    previousTask: task,
    nextTask: meta,
    previousState: { pinned: false, archived: false },
    nextState: { pinned: false, archived: false },
  });
  return meta;
}

export async function deleteTaskTarget(
  target: TaskMutationTarget,
  baseServices: IServiceAccessor,
  platform?: Pick<IPlatformService, "purgeLocalStorageResidue" | "trashTaskRecord"> | null,
  /** `trash` (the default where the platform has a Trash) saves the chat there first; `wipe` does not. */
  mode: DeleteMode = "wipe",
): Promise<void> {
  const { task } = target;
  const services = resolveTaskServices(target, baseServices);
  const result = await deleteTaskRecoverably({
    target: { ...scope(task), ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}) },
    title: task.title ?? "",
    mode,
    platform,
    agentService: services.orvletAgentService,
    deleteTask: () => services.orvletTaskService.deleteTask(scope(task)),
  });
  // A chat the Trash did not take stays in the list: the bulk action reports it as failed.
  if (!result.ok) throw new Error(result.message);
  removeTaskFromTaskCaches(scope(task), platform);
}

/** Collections are local task-index data (the base services); remote tasks have none. */
export async function setTaskTargetCollection(
  target: TaskMutationTarget,
  groupId: string | null,
  baseServices: IServiceAccessor,
): Promise<void> {
  if (target.task.workspaceIdentity?.trim() || target.remoteSessionId) {
    throw new TaskWorkspaceUnavailableError();
  }
  await baseServices.orvletTaskService.setTaskCollection({
    workspacePath: target.task.workspacePath,
    taskId: target.task.taskId,
    groupId,
  });
  bumpTaskListMembershipVersion();
}

/**
 * Row #1836: moves one or several local tasks to an open local project via Local Host's
 * `moveTasksWorkspace` and applies derived renderer cache updates without re-broadcasting to Host.
 */
export async function moveTaskTargetsToProject(
  targets: readonly TaskMutationTarget[],
  destination: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string },
  baseServices: IServiceAccessor,
): Promise<OrvletTaskBulkMoveResult> {
  const targetByKey = new Map<string, TaskMutationTarget>();
  const items = targets.map((target) => {
    const source = {
      workspacePath: target.task.workspacePath,
      ...(target.task.workspaceIdentity?.trim()
        ? { workspaceIdentity: target.task.workspaceIdentity.trim() }
        : {}),
      ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
    };
    targetByKey.set(buildTaskEntityKey(target.task), target);
    return { taskId: target.task.taskId, source };
  });
  const result = await baseServices.orvletTaskService.moveTasksWorkspace({
    items,
    destination: {
      workspacePath: destination.workspacePath,
      ...(destination.workspaceIdentity?.trim()
        ? { workspaceIdentity: destination.workspaceIdentity.trim() }
        : {}),
      ...(destination.remoteSessionId ? { remoteSessionId: destination.remoteSessionId } : {}),
    },
  });
  if (result.moved.length > 0) {
    const sessionStore = useOrvletSessionStore.getState();
    const decorationsStore = useTaskDecorationsStore.getState();
    const restStore = useTaskRestStore.getState();
    const resumeStore = useResumeAtResetStore.getState();
    for (const entry of result.moved) {
      const sourceEntityKey = buildTaskEntityKey({
        taskId: entry.taskId,
        workspacePath: entry.source.workspacePath,
        workspaceIdentity: entry.source.workspaceIdentity,
      });
      const destinationEntityKey = buildTaskEntityKey(entry.meta);
      const original = targetByKey.get(sourceEntityKey);
      const previousTask: OrvletTaskMeta = original?.task ?? {
        ...entry.meta,
        workspacePath: entry.source.workspacePath,
        workspaceIdentity: entry.source.workspaceIdentity,
      };
      const pinned = original?.pinned === true;
      sessionStore.removeTaskState(entry.source.workspacePath, entry.taskId, entry.source.workspaceIdentity);
      resumeStore.cancel(
        resumeWorkspaceKey(entry.source.workspacePath, entry.source.workspaceIdentity),
        entry.taskId,
      );
      if (sourceEntityKey !== destinationEntityKey) {
        const icon = decorationsStore.taskIcons[sourceEntityKey];
        if (icon) {
          decorationsStore.setTaskIcon(destinationEntityKey, icon);
          decorationsStore.setTaskIcon(sourceEntityKey, null);
        }
        const color = decorationsStore.taskColors[sourceEntityKey];
        if (color) {
          decorationsStore.setTaskColor(destinationEntityKey, color);
          decorationsStore.setTaskColor(sourceEntityKey, null);
        }
        const restEntry = restStore.entries[sourceEntityKey];
        if (restEntry) {
          restStore.setEntry(destinationEntityKey, restEntry);
          restStore.setEntry(sourceEntityKey, undefined);
        }
      }
      applyTaskQueryCacheMutation({
        previousTask,
        nextTask: entry.meta,
        previousState: { pinned, archived: false },
        nextState: { pinned, archived: false },
      });
    }
    bumpTaskListMembershipVersion();
  }
  return result;
}

/** Mark as completed / not completed (specs/task-quick-actions.md §3). */
export async function setTaskTargetCompleted(
  target: TaskMutationTarget,
  completed: boolean,
  baseServices: IServiceAccessor,
): Promise<OrvletTaskMeta> {
  const { task } = target;
  const meta = await resolveTaskServices(target, baseServices).orvletTaskService.setTaskCompleted({
    ...scope(task),
    completed,
  });
  useTaskQueryCacheStore.getState().updateTaskMetaPreservingMembership(meta);
  if (completed) reconcileTaskQueryCacheUnread(task, meta.unreadAt);
  bumpTaskListMembershipVersion();
  return meta;
}

/**
 * Marks a task read or unread through its own workspace. Clearing passes `expectedUnreadAt`, so a
 * task that became unread again meanwhile keeps its new mark (specs/task-quick-actions.md §4).
 */
export async function setTaskTargetUnread(
  target: TaskMutationTarget,
  unread: boolean,
  baseServices: IServiceAccessor,
): Promise<OrvletTaskMeta> {
  const { task } = target;
  const previousUnreadAt = task.unreadAt;
  if (!unread) setTaskQueryCacheUnreadOverlay(task, undefined);
  try {
    // The change carries the receipt revision this window saw; a stale one changes nothing and the
    // window shows the current state (ledger row 1840).
    const result = await changeTaskReadReceipt(
      resolveTaskServices(target, baseServices).orvletTaskService,
      task,
      !unread,
    );
    const meta: OrvletTaskMeta = {
      ...task,
      unreadAt: result.receipt.state === "unread" ? result.receipt.firstUnreadAt : undefined,
      readRevision: result.receipt.revision,
    };
    reconcileTaskQueryCacheUnread(task, meta.unreadAt);
    bumpTaskListMembershipVersion();
    return meta;
  } catch (error) {
    rollbackTaskQueryCacheUnread(task, previousUnreadAt);
    throw error;
  }
}
