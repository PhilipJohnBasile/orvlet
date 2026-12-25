import type { OrvletTaskMeta } from "@orvlet/shared";
import type { TaskNavEntry } from "@/lib/taskNavigationHistory.js";
import type { TaskEntityKey } from "@/lib/taskQueryCache.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";

export function taskNavigationTargetExists(params: {
  entry: TaskNavEntry;
  visibleTasks: readonly Pick<OrvletTaskMeta, "taskId">[];
  taskMetaByEntityKey: Record<TaskEntityKey, OrvletTaskMeta>;
  /**
   * The window controller's tasks-index row for the entry. Workspaces without an open shell (such as
   * No project) have no task list cache, so this is how their tasks are known to exist.
   */
  controllerTask?: { meta: Pick<OrvletTaskMeta, "taskId"> } | undefined;
}): boolean {
  if (params.visibleTasks.some((task) => task.taskId === params.entry.taskId)) {
    return true;
  }
  if (params.controllerTask?.meta.taskId === params.entry.taskId) {
    return true;
  }

  const cachedTask = params.taskMetaByEntityKey[buildTaskEntityKey(params.entry)];
  if (!cachedTask) {
    return false;
  }

  // move the task list to task query cache Then, the old taskListCache Maybe it is empty.
  // Returning/You can not only look at the old visibleTasks, Otherwise, the actual historical objective will be deleted and displayed as a button but not reacted.
  return cachedTask.taskId === params.entry.taskId;
}
