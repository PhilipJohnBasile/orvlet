// Background-tasks opener for SessionPane (extracted from SessionPane.tsx, row 3494).
// The handler only forwards one open request through the background-tasks
// bridge; no pane state is written.
import { useCallback } from "react";
import { requestOpenBackgroundTasks } from "@/lib/backgroundTasksBridge.js";

export interface SessionPaneBackgroundTasksOpenerInput {
  backgroundTasksRootSessionId: string | null | undefined;
  remoteSessionId?: string | null;
  workspaceIdentity?: string;
  workspacePath: string;
}

export function useSessionPaneBackgroundTasksOpener({
  backgroundTasksRootSessionId,
  remoteSessionId,
  workspaceIdentity,
  workspacePath,
}: SessionPaneBackgroundTasksOpenerInput) {
  const handleOpenBackgroundTasks = useCallback(
    (workId?: string) => {
      if (!backgroundTasksRootSessionId) return;
      requestOpenBackgroundTasks({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        rootSessionId: backgroundTasksRootSessionId,
        ...(workId ? { focusWorkId: workId } : {}),
      });
    },
    [backgroundTasksRootSessionId, remoteSessionId, workspaceIdentity, workspacePath],
  );
  return { handleOpenBackgroundTasks };
}
