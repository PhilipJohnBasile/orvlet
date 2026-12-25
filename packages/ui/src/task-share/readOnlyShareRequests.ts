/**
 * Read-only task link requests (specs/task-share-read-only-link-row3152.md). Menus ask; the session
 * pane showing the task owns the create sheet and opens it.
 */
import { toast } from "@/components/ui/toast.js";

export const READ_ONLY_TASK_SHARE_EVENT = "orvlet:read-only-task-share";

/** Returns false when no pane showed the task. */
export function requestReadOnlyTaskShare(taskId: string, workspace: string, remoteSessionId?: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(READ_ONLY_TASK_SHARE_EVENT, {
    detail: { taskId, workspace, remoteSessionId },
    cancelable: true,
  });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function requestReadOnlyTaskShareOrExplain(taskId: string, workspace: string, remoteSessionId?: string): void {
  if (!requestReadOnlyTaskShare(taskId, workspace, remoteSessionId)) toast("Read-only links require an open task in the desktop app.");
}
