// One removal path for a worktree, shared by the Git pane (parent or worktree project) and the
// worktree project's sidebar menu (specs/worktrees.md, "Worktree projects in the sidebar").
import { useCallback } from "react";
import type { IGitService } from "@orvlet/services";
import { toast } from "@/components/ui/toast.js";
import { reportWorktreeCleanup } from "@/git-action-menu/worktreeEnvironmentFeedback.js";
import {
  describeWorktreeRemoval,
  selectTabsClosedByWorktreeRemoval,
} from "@/git-action-menu/worktreeProjectModel.js";
import { useWorktreeProjectStore } from "@/git-action-menu/worktreeProjectStore.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { hasRunningWorkspaceChat } from "@/lib/workspaceRemovalSafety.js";
import { releaseWorkspaceRuntimeAfterProjectRemoval } from "@/lib/workspaceRuntimeRelease.js";
import { logger } from "@/logger.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { selectWorkspaceOrvletState } from "@/store/orvletSessionStoreSelectors.js";
import { invalidateTaskQueryCacheByScopes } from "@/store/taskQueryCacheStore.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";

export interface WorktreeRemovalTarget {
  /** The parent checkout the worktree belongs to (removal runs Git there). */
  parentWorkspacePath: string;
  worktreePath: string;
  branch: string | null;
  permanent?: boolean;
}

/** True when a task of this window is running in the worktree (it must not be removed or cleaned up). */
export function isWorktreeTaskRunning(worktreePath: string): boolean {
  const workspaceState = selectWorkspaceOrvletState(useOrvletSessionStore.getState(), worktreePath);
  return hasRunningWorkspaceChat({ workspaceState, taskItems: [] });
}

/** Closes a removed worktree's sidebar entries like "Remove from sidebar" (specs/worktrees.md). */
export function useCloseWorktreeProjectEntries(): (worktreePath: string) => void {
  const tabStoreApi = useTabStoreApi();
  const { orvletTaskService } = useBaseWorkspaceServices();
  return useCallback(
    (worktreePath: string) => {
      const tabs = tabStoreApi.getState().tabs.filter(isWorkspaceTab);
      for (const tab of selectTabsClosedByWorktreeRemoval(tabs, worktreePath)) {
        logger.info("[GitWorktrees] Removing the sidebar entry of a removed worktree", { tabId: tab.id });
        tabStoreApi.getState().closeTab(tab.id);
        releaseWorkspaceRuntimeAfterProjectRemoval({ tab, orvletTaskService });
        invalidateTaskQueryCacheByScopes([{ workspacePath: tab.workspacePath }]);
      }
      useWorktreeProjectStore.getState().forget(worktreePath);
    },
    [orvletTaskService, tabStoreApi],
  );
}

/**
 * Confirms, removes the worktree on its Host (which runs the environment cleanup first), reports the
 * cleanup, and on success removes the worktree's sidebar entry like "Remove from sidebar" does.
 * Resolves true when the worktree was removed.
 */
export function useWorktreeRemoval(
  gitService: Pick<IGitService, "removeWorktree">,
): (target: WorktreeRemovalTarget) => Promise<boolean> {
  const requestConfirmation = useConfirmDialog();
  const closeEntries = useCloseWorktreeProjectEntries();

  return useCallback(
    async (target: WorktreeRemovalTarget) => {
      const closeWorktreeProjectEntries = () => closeEntries(target.worktreePath);
      const hasRunningTask = isWorktreeTaskRunning(target.worktreePath);
      const confirmed = await requestConfirmation({
        title: "Remove worktree?",
        description: describeWorktreeRemoval({ ...target, hasRunningTask }),
        confirmLabel: "Remove worktree",
        confirmVariant: "destructive",
      });
      if (!confirmed) return false;
      try {
        let result = await gitService.removeWorktree({
          workspacePath: target.parentWorkspacePath,
          worktreePath: target.worktreePath,
        });
        if (!result.removed && result.issue?.code === "dirty") {
          const discard = await requestConfirmation({
            title: "Discard local changes?",
            description: `${result.issue.message} Removing it now permanently deletes those paths.`,
            confirmLabel: "Discard and remove",
            confirmVariant: "destructive",
          });
          if (!discard) return false;
          result = await gitService.removeWorktree({
            workspacePath: target.parentWorkspacePath,
            worktreePath: target.worktreePath,
            discardChanges: true,
          });
        }
        if (!result.removed) {
          // A cleanup still running is reported with its output; anything else by the issue text.
          if (result.environmentCleanup?.status === "running") reportWorktreeCleanup(result, target.branch);
          else toast(result.issue?.message ?? "The worktree was not removed.", { variant: "warning" });
          return false;
        }
        toast(
          `Removed the worktree${target.branch ? ` for ${target.branch}` : ""}. Its tasks stay in the local task history.`,
        );
        reportWorktreeCleanup(result, target.branch);
        closeWorktreeProjectEntries();
        return true;
      } catch (error) {
        toast(getErrorMessage(error), { variant: "warning" });
        return false;
      }
    },
    [closeEntries, gitService, requestConfirmation],
  );
}
