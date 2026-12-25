// Reopen closed task (specs/sidebar-organization.md, "Reopen closed task"): the shortcuts registry
// command `reopenClosedTask` unarchives and opens the most recent task archived from this window.
import { useCallback } from "react";
import { toast } from "@/components/ui/toast.js";
import { useAppKeyboard } from "@/hooks/useAppKeyboard.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { logger } from "@/logger.js";
import { useClosedTaskStackStore } from "@/sidebar-tasks/closedTaskStack.js";
import { unarchiveTaskTarget } from "@/sidebar-tasks/taskMutations.js";

export function useReopenClosedTask(): () => Promise<void> {
  const { intl } = useOrvletIntl();
  const baseServices = useBaseWorkspaceServices();
  return useCallback(async () => {
    const stack = useClosedTaskStackStore.getState();
    for (let entry = stack.pop(); entry; entry = useClosedTaskStackStore.getState().pop()) {
      try {
        await unarchiveTaskTarget(
          { task: entry.task, ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}) },
          baseServices,
        );
      } catch (error) {
        // Deleted, or its remote workspace is gone: try the next closed task.
        logger.info("[SidebarTasks] Closed task could not be reopened", {
          taskId: entry.taskId,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      // The normal selection path of the target workspace's shell opens it (leaving Settings too).
      requestOpenTaskForApproval({
        taskId: entry.taskId,
        workspacePath: entry.workspacePath,
        ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
      });
      return;
    }
    toast(intl.formatMessage({ id: "taskList.reopenNone" }));
  }, [baseServices, intl]);
}

/** Registers the window shortcut; mounted once by the window's sidebar. */
export function useReopenClosedTaskShortcut(): void {
  const reopen = useReopenClosedTask();
  useAppKeyboard({ reopenClosedTask: () => void reopen() });
}
