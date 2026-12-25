import type { IOrvletTaskService } from "@orvlet/services";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { logger } from "@/logger.js";

export function releaseWorkspaceRuntimeAfterProjectRemoval({
  tab,
  orvletTaskService,
}: {
  tab: Pick<WorkspaceTabState, "workspacePath" | "workspaceIdentity">;
  orvletTaskService: Pick<IOrvletTaskService, "releaseWorkspacePreparation">;
}): void {
  const workspaceIdentity = tab.workspaceIdentity?.trim() || undefined;
  void orvletTaskService
    .releaseWorkspacePreparation({
      workspacePath: tab.workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    })
    .catch((error: unknown) => {
      // Removing the project first releases the Agent/Terminal runtime that uses the directory as cwd.
      // If release fails, we cannot roll back the UI removal; only the workspace key is recorded so the remaining process can be located easily.
      logger.error("[WorkspaceSidebarItem] removed workspace Released after runtime failed", {
        workspaceKey: workspaceIdentity ?? tab.workspacePath,
        error,
      });
    });
}
