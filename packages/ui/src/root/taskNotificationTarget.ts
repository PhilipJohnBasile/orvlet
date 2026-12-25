import type { OpenTaskForApprovalRequest } from "@/lib/waitingApprovals.js";

/** A sessions index this window subscribes to (see `listLiveSessionsIndexes`). */
export interface TaskNotificationIndexSource {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  /** The remote session of a remote host's index; absent for the local Host. */
  readonly endpointKey?: string;
  readonly sessions: readonly { readonly sessionId: string }[];
}

/** A task known to one of the renderer's task caches. */
export interface TaskNotificationCachedTask {
  readonly taskId: string;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string;
}

/**
 * Where a clicked task notification (or a Handoff continue) opens. Notifications carry only the
 * task id. The sessions indexes the window subscribes to are the authority for which project a task
 * belongs to (the sidebar, Agent Manager and waiting-approvals indicator read them); the older task
 * caches are consulted when no index lists the task. A remote task keeps its workspace identity, so
 * it never resolves to a local project with the same path.
 */
export function resolveTaskNotificationTarget(
  taskId: string,
  sources: {
    readonly indexes: readonly TaskNotificationIndexSource[];
    readonly cachedTasks: readonly TaskNotificationCachedTask[];
    /**
     * The window controller's task lists (the sidebar's Timeline and "No project" sections). A task of
     * a workspace whose sessions index this window does not subscribe to (a "No project" task while a
     * project is active) is found only here.
     */
    readonly controllerTask?: (taskId: string) => TaskNotificationCachedTask | undefined;
  },
): OpenTaskForApprovalRequest | null {
  for (const index of sources.indexes) {
    if (index.sessions.some((session) => session.sessionId === taskId)) {
      const workspaceIdentity = index.workspaceIdentity?.trim();
      return {
        taskId,
        workspacePath: index.workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(index.endpointKey ? { remoteSessionId: index.endpointKey } : {}),
      };
    }
  }
  const cached = sources.cachedTasks.find((task) => task.taskId === taskId) ?? sources.controllerTask?.(taskId);
  if (!cached) return null;
  const workspaceIdentity = cached.workspaceIdentity?.trim();
  const remoteSessionId = cached.remoteSessionId?.trim();
  return {
    taskId,
    workspacePath: cached.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  };
}
