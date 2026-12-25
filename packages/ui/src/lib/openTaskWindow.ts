// "Open in new window" (specs/desktop-windows.md, section 2): a task window attaches to the Local
// Host of the window that owns the task. Remote tasks are excluded, because their scoped service
// connection belongs to the window that opened the remote workspace.
import type { IPlatformService } from "@orvlet/shared";

export function buildOpenTaskInNewWindowHandler(
  platform: IPlatformService | null | undefined,
  task: {
    taskId: string | null | undefined;
    workspacePath: string | null | undefined;
    workspaceIdentity?: string | null;
    remoteSessionId?: string | null;
    title?: string | null;
  },
): (() => void) | undefined {
  const openTaskWindow = platform?.openTaskWindow;
  const { taskId, workspacePath } = task;
  const workspaceIdentity = task.workspaceIdentity?.trim();
  if (
    !openTaskWindow ||
    !taskId ||
    !workspacePath ||
    (workspaceIdentity && workspaceIdentity !== workspacePath) ||
    task.remoteSessionId
  ) {
    return undefined;
  }
  const title = task.title?.trim().slice(0, 200);
  return () => openTaskWindow({ taskId, workspacePath, ...(title ? { title } : {}) });
}
