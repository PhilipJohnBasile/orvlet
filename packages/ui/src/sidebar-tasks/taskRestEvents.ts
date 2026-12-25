// Settle side effects (specs/settle-snooze.md, row 3179): a task that settles closes the workspace's
// terminals that sit at an idle prompt (their output is archived first, as any tab close does) and
// dismisses an unanswered async question from the screen. The question stays with the task; waking the
// task shows it again. This module is also the one settle side-effect path (menu, selection and
// auto-settle clock) and remembers a pin's Space position for Undo.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { logger } from "@/logger.js";
import { resumeWorkspaceKey, useResumeAtResetStore } from "@/sidebar-tasks/resumeAtResetStore.js";
import { buildPinnedTaskKey, findActiveSpace, useSidebarSpacesStore } from "@/sidebar-tasks/spaces.js";
import type { TaskRestEntry } from "@/sidebar-tasks/taskRest.js";

export interface TaskSettledEvent {
  /** `workspaceIdentity?.trim() || workspacePath`. */
  workspaceKey: string;
  taskId: string;
}

type TaskSettledListener = (event: TaskSettledEvent) => void;

const listeners = new Set<TaskSettledListener>();

export function subscribeTaskSettled(listener: TaskSettledListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Called by the task menu and the auto-settle clock after the rest entry is stored. */
export function notifyTaskSettled(event: TaskSettledEvent): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(event);
    } catch {
      // One listener must not stop the others.
    }
  }
}

/** A settled task hides its unanswered question; a snoozed one keeps it until its wake time. */
export function dismissesUnansweredQuestion(entry: TaskRestEntry | undefined): boolean {
  return entry?.settledAt !== undefined;
}

/**
 * The one settle side-effect path: a pending Resume-at-reset is cancelled, the rest event closes
 * idle terminals and dismisses an unanswered question, and the project's run-on-settle actions start
 * in the task's folder. Undo does not stop a run that already started.
 */
export function afterTaskSettled(
  task: OrvletTaskMeta,
  environmentService: { runSettleActions: (ref: { workspacePath: string; workspaceIdentity?: string }) => Promise<unknown> } | null | undefined,
): void {
  const workspaceKey = resumeWorkspaceKey(task.workspacePath, task.workspaceIdentity);
  useResumeAtResetStore.getState().cancel(workspaceKey, task.taskId);
  notifyTaskSettled({ workspaceKey, taskId: task.taskId });
  if (environmentService) {
    void environmentService
      .runSettleActions({
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity.trim() } : {}),
      })
      .catch((error: unknown) => logger.debug("[TaskRest] run-on-settle actions did not run", { error: error instanceof Error ? error.message : String(error) }));
  }
}

/** The task's place in the active Space's manual pin order, remembered so Undo can restore it. */
export function readPinPlace(task: OrvletTaskMeta): { spaceId: string; key: string; index: number } | null {
  const space = findActiveSpace(useSidebarSpacesStore.getState());
  if (!space) return null;
  const key = buildPinnedTaskKey(task.workspacePath, task.taskId, task.workspaceIdentity);
  const index = (space.pinnedTasks ?? []).indexOf(key);
  return index >= 0 ? { spaceId: space.id, key, index } : null;
}

/** Puts a re-pinned task's key back at its remembered Space index (the time order restores itself). */
export function restorePinPlace(task: OrvletTaskMeta, place: { spaceId: string; key: string; index: number } | null): void {
  if (place) useSidebarSpacesStore.getState().restorePinnedTask(place.spaceId, place.key, place.index, task.title ?? task.taskId);
}
