import type { OrvletTaskMeta, OrvletTaskRuntimeStatus } from "@orvlet/shared";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import type { WorkspaceOrvletUIState } from "@/store/orvletSessionStoreTypes.js";
import { isChatTaskRunning } from "@/lib/chatStatus.js";

export function hasRunningWorkspaceChat(params: {
  workspaceState: Pick<WorkspaceOrvletUIState, "draftRuntime" | "taskRuntimeByTaskId">;
  taskItems: Pick<OrvletTaskMeta, "taskId">[];
}): boolean {
  if (isChatTaskRunning(params.workspaceState.draftRuntime.status)) {
    return true;
  }

  return Object.values(params.workspaceState.taskRuntimeByTaskId).some((runtimeState) =>
    isWorkspaceRemovalBlockingRuntimeStatus(runtimeState.status),
  );
}

function isWorkspaceRemovalBlockingRuntimeStatus(status: OrvletTaskRuntimeStatus): boolean {
  return isChatTaskRunning(status);
}

type LiveSessionSummary = Pick<SessionSummary, "sessionId" | "phase" | "pendingInteraction" | "hasQueuedInput">;

/**
 * A session that still owns its checkout (specs/worktrees.md, "Cleaning up old worktrees"): it is
 * running or warming up, it is waiting for the user, or its submitted first input is held for
 * worktree setup. Read from the live sessions indexes, which know tasks this window's own
 * runtime state has never opened.
 */
export function isLiveSessionSummary(summary: LiveSessionSummary): boolean {
  return (
    summary.phase === "running" ||
    summary.phase === "prewarming" ||
    summary.pendingInteraction !== undefined ||
    summary.hasQueuedInput === true
  );
}

/**
 * Project removal gate (row 3212, specs/task-history-deletion.md): counts only the threads the
 * project list shows — including resting, snoozed and not-yet-loaded ones, which the live sessions
 * index knows even when this window has never opened their runtime. A loaded runtime of a thread
 * outside the list is not counted.
 */
export function hasRunningListedWorkspaceChat(params: {
  workspaceState: Pick<WorkspaceOrvletUIState, "draftRuntime" | "taskRuntimeByTaskId">;
  taskItems: readonly Pick<OrvletTaskMeta, "taskId">[];
  liveSessions?: readonly LiveSessionSummary[];
}): boolean {
  if (isChatTaskRunning(params.workspaceState.draftRuntime.status)) {
    return true;
  }
  for (const task of params.taskItems) {
    const runtimeState = params.workspaceState.taskRuntimeByTaskId[task.taskId];
    if (runtimeState !== undefined) {
      if (isWorkspaceRemovalBlockingRuntimeStatus(runtimeState.status)) return true;
      continue;
    }
    if (
      params.liveSessions?.some(
        (session) => session.sessionId === task.taskId && isLiveSessionSummary(session),
      )
    ) {
      return true;
    }
  }
  return false;
}

/** Workspace paths of every index holding at least one live session, each path once. */
export function collectLiveWorktreePaths(
  indexes: readonly { workspacePath: string; sessions: readonly LiveSessionSummary[] }[],
): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const index of indexes) {
    if (index.sessions.some(isLiveSessionSummary)) paths.add(index.workspacePath);
  }
  return paths;
}
