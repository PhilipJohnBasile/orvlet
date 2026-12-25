// Run on settle (specs/project-environments.md, "Repository actions and workspace overrides"): when a worktree
// workspace moves from live to settled while the app is open, the Local Host starts the actions marked
// `run_on_settle`. It never fires for a workspace that was already settled when the app started, only on the move, and
// the Host runs nothing unless the environment is enabled and the folder trusted.
import { useEffect, useRef } from "react";
import type { IEnvironmentService } from "@orvlet/services";
import type { SettleDecision } from "@orvlet/shared/workspace-settle";
import { worktreeProjectKey, type ArrangedProjectTab, type WorktreeProjectTabLike } from "@/git-action-menu/worktreeProjectModel.js";
import { logger } from "@/logger.js";
import { newlySettledKeys } from "@/WorkspaceSidebar/runOnSettleModel.js";

export function useRunOnSettle(params: {
  entries: ReadonlyArray<ArrangedProjectTab<WorktreeProjectTabLike>>;
  decisions: ReadonlyMap<string, SettleDecision>;
  environmentService: Pick<IEnvironmentService, "runSettleActions"> | null | undefined;
}): void {
  const { entries, decisions, environmentService } = params;
  const previous = useRef<Map<string, boolean> | null>(null);
  useEffect(() => {
    for (const key of newlySettledKeys(previous.current, decisions)) {
      const entry = entries.find((candidate) => candidate.worktree && worktreeProjectKey(candidate.tab) === key);
      if (!entry || !environmentService) continue;
      void environmentService
        .runSettleActions({
          workspacePath: entry.tab.workspacePath,
          ...(entry.tab.workspaceIdentity ? { workspaceIdentity: entry.tab.workspaceIdentity } : {}),
        })
        // The Host refuses (nothing enabled, folder not trusted) with a plain reason; that is not an error to show.
        .catch((error: unknown) => logger.debug("[run-on-settle] not run", { error: error instanceof Error ? error.message : String(error) }));
    }
    previous.current = new Map([...decisions].map(([key, decision]) => [key, decision.settled === true]));
  }, [decisions, entries, environmentService]);
}
