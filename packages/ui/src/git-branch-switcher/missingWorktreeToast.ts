// The toast for a branch held by a worktree whose folder was deleted (row 2487, specs/worktrees.md): it names the
// folder and offers to remove the stale record (git worktree prune), then reloads the branch list.
import { toast } from "@/components/ui/toast.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function notifyMissingWorktreeFolder(input: {
  intl: { formatMessage(descriptor: { id: string }, values?: Record<string, string>): string };
  gitService: { pruneWorktrees(params: { workspacePath: string; workspaceIdentity?: string }): Promise<unknown> };
  workspacePath: string;
  workspaceIdentity?: string;
  messageId: string;
  folder: string;
  reload: () => Promise<void> | void;
}): void {
  const { intl, gitService, workspacePath, workspaceIdentity } = input;
  toast(intl.formatMessage({ id: input.messageId }, { branchName: input.folder }), {
    actionLabel: intl.formatMessage({ id: "git.branchSwitcher.error.removeWorktreeRecord" }),
    onAction: () => {
      void gitService
        .pruneWorktrees({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
        .then(() => {
          toast(intl.formatMessage({ id: "git.branchSwitcher.worktreeRecordRemoved" }));
          return input.reload();
        })
        .catch((error: unknown) =>
          toast(intl.formatMessage({ id: "git.branchSwitcher.error.requestFailed" }, { error: getErrorMessage(error) })),
        );
    },
    // Only the warning and info variants draw the action button.
    variant: "warning",
    durationMs: 10_000,
    dismissible: true,
  });
}
