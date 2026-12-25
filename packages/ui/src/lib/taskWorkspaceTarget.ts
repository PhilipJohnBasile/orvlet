// Finds the workspace of a task in this window (for notification actions and task menus). A remote
// task is routed by its own workspace identity, never by a local path that happens to match.
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";

export interface TaskWorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export function findTaskWorkspaceTarget(taskId: string): TaskWorkspaceTarget | null {
  const workspaces = useOrvletSessionStore.getState().workspaces;
  for (const [workspacePath, workspaceState] of Object.entries(workspaces)) {
    const taskMeta = workspaceState.taskListCache?.find((task) => task.taskId === taskId);
    if (workspaceState.activeTaskId !== taskId && !taskMeta) continue;
    const identity = taskMeta?.workspaceIdentity?.trim();
    return {
      workspacePath: taskMeta?.workspacePath ?? workspacePath,
      ...(identity ? { workspaceIdentity: identity } : {}),
    };
  }
  const cached = Object.values(useTaskQueryCacheStore.getState().taskMetaByEntityKey).find(
    (task) => task.taskId === taskId,
  );
  if (!cached) return null;
  const identity = cached.workspaceIdentity?.trim();
  return {
    workspacePath: cached.workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
  };
}
