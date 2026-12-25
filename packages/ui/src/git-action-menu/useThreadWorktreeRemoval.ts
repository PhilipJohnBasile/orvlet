// Delete with the thread (row 3053, specs/worktrees.md "Automatic worktree cleanup"): after a thread is
// deleted with "Also remove its worktree" checked, the Host removes the worktree only through the same
// re-checked cleanup path (clean, commits held elsewhere, no live task); anything else keeps it with the reason.
import { useCallback } from "react";
import type { GitThreadWorktree } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import { toast } from "@/components/ui/toast.js";
import { useCloseWorktreeProjectEntries } from "@/git-action-menu/useWorktreeRemoval.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function useThreadWorktreeRemoval(): (gitService: Pick<IGitService, "cleanupWorktrees">, worktree: GitThreadWorktree) => Promise<void> {
  const closeEntries = useCloseWorktreeProjectEntries();
  return useCallback(
    async (gitService, worktree) => {
      try {
        const outcome = await gitService.cleanupWorktrees({
          workspacePath: worktree.parentWorkspacePath,
          olderThanDays: 1,
          ignoreAge: true,
          worktreePaths: [worktree.worktreePath],
        });
        if (outcome.removed.length > 0) {
          closeEntries(worktree.worktreePath);
          toast(`Removed the worktree of ${worktree.branch}; the branch was kept.`);
        } else {
          const reason = outcome.skipped[0]?.reason ?? outcome.failed[0]?.message ?? "It could not be removed.";
          toast(`Kept the worktree of ${worktree.branch}: ${reason}`, { variant: "warning" });
        }
      } catch (error) {
        toast(`Kept the worktree of ${worktree.branch}: ${getErrorMessage(error)}`, { variant: "warning" });
      }
    },
    [closeEntries],
  );
}
