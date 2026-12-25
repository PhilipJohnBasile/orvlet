import { useEffect, useState } from "react";
import { listLiveSessionsIndexes, observeAllSessionsIndexes, type LiveSessionsIndexScope } from "@/v4/sessionsIndexRegistry.js";

/** A turn is active while a task of the project is running or starting. */
const ACTIVE_PHASES = new Set(["running", "prewarming"]);

function projectKey(scope: { workspacePath: string; workspaceIdentity?: string }): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath;
}

/**
 * Whether any task of this project (identity rule `workspaceIdentity?.trim() || workspacePath`) has
 * an active turn, from the sessions indexes this window already subscribes to. Pure; exported for tests.
 */
export function isAnyProjectTaskRunning(
  scopes: readonly Pick<LiveSessionsIndexScope, "workspacePath" | "workspaceIdentity" | "sessions">[],
  project: { workspacePath: string; workspaceIdentity?: string },
): boolean {
  const key = projectKey(project);
  return scopes.some(
    (scope) =>
      projectKey(scope) === key &&
      scope.sessions.some((session) => ACTIVE_PHASES.has(String(session.phase))),
  );
}

/** Live {@link isAnyProjectTaskRunning} for the Git pane (specs/worktrees.md, "Update from base"). */
export function useWorkspaceTaskRunning(workspacePath: string, workspaceIdentity?: string): boolean {
  const [running, setRunning] = useState(() =>
    isAnyProjectTaskRunning(listLiveSessionsIndexes(), { workspacePath, workspaceIdentity }),
  );
  useEffect(() => {
    const update = () =>
      setRunning(isAnyProjectTaskRunning(listLiveSessionsIndexes(), { workspacePath, workspaceIdentity }));
    update();
    return observeAllSessionsIndexes(update);
  }, [workspacePath, workspaceIdentity]);
  return running;
}
