// After the Host removed an attempt's worktree (specs/attempts.md, "Cleanup"), its sidebar entry is
// removed with the same steps as a worktree removal from the Git pane (specs/worktrees.md).
import type { IOrvletTaskService } from "@orvlet/services";
import { selectTabsClosedByWorktreeRemoval } from "@/git-action-menu/worktreeProjectModel.js";
import { useWorktreeProjectStore } from "@/git-action-menu/worktreeProjectStore.js";
import { releaseWorkspaceRuntimeAfterProjectRemoval } from "@/lib/workspaceRuntimeRelease.js";
import { logger } from "@/logger.js";
import { invalidateTaskQueryCacheByScopes } from "@/store/taskQueryCacheStore.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import type { useTabStoreApi } from "@/store/TabStoreProvider.js";

export function closeRemovedAttemptWorktrees(
  tabStoreApi: ReturnType<typeof useTabStoreApi>,
  worktreePath: string,
  orvletTaskService: Pick<IOrvletTaskService, "releaseWorkspacePreparation"> | null,
): void {
  const tabs = tabStoreApi.getState().tabs.filter(isWorkspaceTab);
  for (const tab of selectTabsClosedByWorktreeRemoval(tabs, worktreePath)) {
    logger.info("[attempts] Removing the sidebar entry of a removed attempt worktree", { tabId: tab.id });
    tabStoreApi.getState().closeTab(tab.id);
    if (orvletTaskService) releaseWorkspaceRuntimeAfterProjectRemoval({ tab, orvletTaskService });
    invalidateTaskQueryCacheByScopes([{ workspacePath: tab.workspacePath }]);
  }
  useWorktreeProjectStore.getState().forget(worktreePath);
}
