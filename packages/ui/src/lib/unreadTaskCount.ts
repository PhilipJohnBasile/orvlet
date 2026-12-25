import { getVisibleTaskMetas } from "@/store/orvletSessionStoreSelectors.js";
import type { WorkspaceOrvletUIState } from "@/store/orvletSessionStoreTypes.js";

type WorkspaceUnreadState = Pick<
  WorkspaceOrvletUIState,
  "optimisticTaskListByTaskId" | "taskListCache"
> &
  Partial<Pick<WorkspaceOrvletUIState, "taskUnreadByTaskId">>;

export function countAllUnreadTasks(workspaces: Record<string, WorkspaceUnreadState>): number {
  const countedTaskKeys = new Set<string>();
  const visitedWorkspaceStates = new WeakSet<object>();

  for (const [workspaceKey, workspace] of Object.entries(workspaces)) {
    if (visitedWorkspaceStates.has(workspace)) {
      continue;
    }
    visitedWorkspaceStates.add(workspace);
    // Unread state now united task meta.unreadAt for the appropriate.
    // Dock badge You must read the same metadata with the blue point of the task list and no longer depend on the old temporary map.
    const visibleTasks = getVisibleTaskMetas(workspace);
    for (const task of visibleTasks) {
      if (!task.unreadAt) {
        continue;
      }
      countedTaskKeys.add(
        `${task.workspaceIdentity?.trim() || task.workspacePath}::${task.taskId}`,
      );
    }

    if (visibleTasks.length > 0) {
      continue;
    }

    // remote workspace It will be retained simultaneously path key and workspaceIdentity key The compatibility state.
    // here to workspaceKey + taskId Weight and jump over the same object reference, avoiding the window not read angles put the same remote end task counted twice.
    for (const taskId of Object.keys(workspace.taskUnreadByTaskId ?? {})) {
      countedTaskKeys.add(`${workspaceKey}::${taskId}`);
    }
  }

  return countedTaskKeys.size;
}
