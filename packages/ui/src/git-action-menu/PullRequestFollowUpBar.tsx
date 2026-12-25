// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Follow-up actions for the branch's pull request (specs/pr-follow-up-actions.md): Push updates (N),
// Mark ready, Reopen, a confirmed Delete remote branch, a merge dialog limited to the repository's
// allowed methods, and the safe diverged state. Orvlet never force-pushes.
import { reportPushFailure } from "@/git-action-menu/gitAuthProblem.js";
import { useEffect, useState } from "react";
import type { GitHubPullRequest, GitHubError } from "@orvlet/shared";
import { ClipboardCopyIcon, GitMergeIcon, LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { sendTextToTaskComposer } from "@/git-action-menu/fixChecksToComposer.js";
import { MergePullRequestDialog } from "@/git-action-menu/MergePullRequestDialog.js";
import { derivePullRequestFollowUps, integratePrompt, syncCommand } from "@/git-action-menu/pullRequestFollowUps.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { runOptimisticPullRequestAction } from "@/git-action-menu/optimisticPullRequestAction.js";

export { MergePullRequestDialog } from "@/git-action-menu/MergePullRequestDialog.js";

export interface BranchSyncFacts {
  branchName: string | null;
  ahead: number;
  behind: number;
  /** The branch has an upstream on the remote. */
  published: boolean;
}

const describe = (error: GitHubError) => error.message;

export function PullRequestFollowUps({
  workspacePath,
  workspaceIdentity,
  taskId,
  pullRequest,
  sync,
  onChanged,
  onOptimisticPullRequest,
  onRestorePullRequest,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null;
  pullRequest: GitHubPullRequest;
  sync: BranchSyncFacts;
  onChanged: () => void;
  onOptimisticPullRequest?: (
    updater: (current: GitHubPullRequest | null) => GitHubPullRequest | null,
  ) => GitHubPullRequest | null;
  onRestorePullRequest?: (snapshot: GitHubPullRequest | null) => void;
}) {
  const { gitService } = useServices();
  const requestConfirmation = useConfirmDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const [optimisticError, setOptimisticError] = useState<string | null>(null);
  const [localOverride, setLocalOverride] = useState<Partial<Pick<GitHubPullRequest, "isDraft" | "state">> | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  useEffect(() => {
    setLocalOverride(null);
  }, [pullRequest.number, pullRequest.isDraft, pullRequest.state]);
  const effectivePullRequest: GitHubPullRequest = localOverride
    ? { ...pullRequest, ...localOverride }
    : pullRequest;
  const target = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
  const actions = derivePullRequestFollowUps({
    pullRequest: { state: effectivePullRequest.state, isDraft: effectivePullRequest.isDraft },
    ahead: sync.ahead,
    behind: sync.behind,
    published: sync.published,
    onBase: sync.branchName === effectivePullRequest.baseRefName,
  });
  const branch = effectivePullRequest.headRefName;

  const run = async (id: string, work: () => Promise<{ ok: true } | { ok: false; error: GitHubError }>, done: string) => {
    setBusy(id);
    setOptimisticError(null);
    try {
      const result = await work();
      if (!result.ok) {
        setOptimisticError(describe(result.error));
        toast(describe(result.error), { variant: "warning" });
      } else {
        toast(done);
      }
    } catch (error) {
      const message = getErrorMessage(error);
      setOptimisticError(message);
      toast(message, { variant: "warning" });
    } finally {
      setBusy(null);
      onChanged();
    }
  };

  const runOptimisticStateChange = async (
    id: string,
    patch: Partial<Pick<GitHubPullRequest, "isDraft" | "state">>,
    work: () => Promise<{ ok: true } | { ok: false; error: GitHubError }>,
    done: string,
  ) => {
    const outcome = await runOptimisticPullRequestAction({
      captureSnapshot: () => ({
        local: localOverride,
        parent: onOptimisticPullRequest
          ? onOptimisticPullRequest((current) => (current ? { ...current, ...patch } : current))
          : null,
      }),
      applyOptimistic: () => {
        setLocalOverride((current) => ({ ...current, ...patch }));
      },
      execute: async () => {
        const result = await work();
        if (!result.ok) {
          throw new Error(describe(result.error));
        }
        return result;
      },
      commit: () => {
        toast(done);
        onChanged();
      },
      rollback: (snapshot) => {
        setLocalOverride(snapshot.local);
        if (onRestorePullRequest && snapshot.parent !== null) {
          onRestorePullRequest(snapshot.parent);
        }
      },
      onPendingChange: (pending) => setBusy(pending ? id : null),
      onError: (message) => {
        setOptimisticError(message);
        if (message) toast(message, { variant: "warning" });
      },
      fallbackErrorMessage: "Could not update pull request state.",
    });
    return outcome;
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied the command.");
    } catch (error) {
      toast(`Could not copy: ${getErrorMessage(error)}`, { variant: "warning" });
    }
  };

  // Row 3044: a merged pull request can be reverted on GitHub; the Host opens the revert pull request.
  const revertable = pullRequest.state === "merged";
  const revert = async () => {
    const confirmed = await requestConfirmation({
      testId: "git-revert-pr-dialog",
      title: `Revert pull request #${pullRequest.number}?`,
      description: `Opens a new pull request on GitHub that reverts #${pullRequest.number} “${pullRequest.title}”. Nothing is merged and the original pull request is not changed.`,
      confirmLabel: "Open revert pull request",
    });
    if (!confirmed) return;
    setBusy("revert");
    try {
      const result = await gitService.revertPullRequest({ ...target, number: pullRequest.number });
      if (!result.ok) toast(`GitHub did not open the revert: ${describe(result.error)}`, { variant: "warning" });
      else toast(`Opened revert pull request #${result.value.number}: ${result.value.url}`);
    } catch (error) {
      toast(getErrorMessage(error), { variant: "warning" });
    } finally {
      setBusy(null);
      onChanged();
    }
  };

  const mergeable =
    effectivePullRequest.state === "open" && !effectivePullRequest.isDraft && sync.ahead === 0 && sync.behind === 0 && Boolean(effectivePullRequest.headSha);
  const canConvertToDraft =
    effectivePullRequest.state === "open" &&
    !effectivePullRequest.isDraft &&
    typeof gitService.markPullRequestDraft === "function";
  if (actions.length === 0 && !mergeable && !revertable && !canConvertToDraft) return null;
  const diverged = actions.some((action) => action.id === "sync");
  const command = syncCommand(branch);

  return (
    <div
      className="flex flex-col gap-1.5"
      data-testid="git-pr-follow-ups"
      data-optimistic-pending={busy === "ready" || busy === "draft" || busy === "reopen" ? "true" : undefined}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {actions.map((action) => {
          if (action.id === "sync") return null;
          return (
            <Button
              key={action.id}
              type="button"
              size="sm"
              variant={action.tone === "primary" ? "default" : "outline"}
              disabled={busy !== null}
              data-testid={`git-pr-action-${action.id}`}
              data-optimistic-pending={busy === action.id ? "true" : undefined}
              onClick={() => {
                if (action.id === "push") {
                  void (async () => {
                    setBusy("push");
                    setOptimisticError(null);
                    try {
                      await gitService.push(target);
                      toast("Pushed the branch.");
                    } catch (error) {
                      if (!reportPushFailure(getErrorMessage(error))) toast(getErrorMessage(error), { variant: "warning" });
                    } finally {
                      setBusy(null);
                      onChanged();
                    }
                  })();
                } else if (action.id === "ready") {
                  void runOptimisticStateChange(
                    "ready",
                    { isDraft: false },
                    () => gitService.markPullRequestReady({ ...target, number: effectivePullRequest.number }),
                    "Marked the pull request ready for review.",
                  );
                } else if (action.id === "reopen") {
                  void runOptimisticStateChange(
                    "reopen",
                    { state: "open" },
                    () => gitService.reopenPullRequest({ ...target, number: effectivePullRequest.number }),
                    "Reopened the pull request.",
                  );
                } else if (action.id === "deleteRemote") {
                  void (async () => {
                    const confirmed = await requestConfirmation({
                      testId: "git-delete-remote-branch-dialog",
      title: "Delete remote branch?",
                      description: `Deletes ${branch} on GitHub. Your local branch is kept.`,
                      confirmLabel: "Delete",
                      confirmVariant: "destructive",
                    });
                    if (confirmed) await run("deleteRemote", () => gitService.deleteRemoteBranch({ ...target, branch }), "Deleted the remote branch.");
                  })();
                }
              }}
            >
              {busy === action.id ? <LoaderIcon className="animate-spin" /> : null}
              {action.label}
            </Button>
          );
        })}
        {canConvertToDraft ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy !== null}
            data-testid="git-pr-action-draft"
            data-optimistic-pending={busy === "draft" ? "true" : undefined}
            onClick={() =>
              void runOptimisticStateChange(
                "draft",
                { isDraft: true },
                () => gitService.markPullRequestDraft({ ...target, number: effectivePullRequest.number }),
                "Converted the pull request to draft.",
              )
            }
          >
            {busy === "draft" ? <LoaderIcon className="animate-spin" /> : null}
            Convert to draft
          </Button>
        ) : null}
        {revertable ? (
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void revert()} data-testid="git-pr-action-revert">
            {busy === "revert" ? <LoaderIcon className="animate-spin" /> : null}
            Revert pull request…
          </Button>
        ) : null}
        {mergeable ? (
          <Button type="button" size="sm" variant="default" disabled={busy !== null} onClick={() => setMergeOpen(true)} data-testid="git-pr-action-merge">
            <GitMergeIcon />
            Merge…
          </Button>
        ) : null}
      </div>
      {optimisticError ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="git-pr-followup-error">
          {optimisticError}
        </p>
      ) : null}
      {diverged ? (
        <div className="flex flex-col gap-1.5 rounded-md border border-warning/40 px-2 py-1.5" data-testid="git-pr-diverged">
          <p className="text-ui-base text-foreground">
            Branch diverged: origin has {sync.behind} {sync.behind === 1 ? "commit" : "commits"} this checkout lacks. Orvlet will not force-push.
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {command ? (
              <>
                <code className="rounded bg-muted px-1.5 py-0.5 text-ui-sm" data-testid="git-pr-diverged-command">
                  {command}
                </code>
                <Button type="button" size="sm" variant="ghost" onClick={() => void copy(command)} data-testid="git-pr-diverged-copy">
                  <ClipboardCopyIcon />
                  Copy
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const sent = sendTextToTaskComposer({ workspacePath, workspaceIdentity, taskId, text: integratePrompt(branch, sync.ahead, sync.behind) });
                toast(sent === "composer" ? "Added the request to the task. Edit it, then send." : "Put the request in the new-task draft. Edit it, then send.");
              }}
              data-testid="git-pr-diverged-ask"
            >
              Ask agent to integrate
            </Button>
          </div>
        </div>
      ) : null}
      <MergePullRequestDialog
        open={mergeOpen}
        onOpenChange={setMergeOpen}
        workspacePath={workspacePath}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
        pullRequest={pullRequest}
        onMerged={onChanged}
      />
    </div>
  );
}
