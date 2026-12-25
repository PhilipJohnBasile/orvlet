// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Merge confirmation dialog limited to the repository's allowed merge methods (specs/pr-follow-up-actions.md).
import { useEffect, useState } from "react";
import type { GitHubError, GitHubMergeOptions, GitHubPullRequest } from "@orvlet/shared";
import { GitMergeIcon, LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import {
  allowedMergeMethods,
  defaultMergeMethod,
  loadMergePrefs,
  saveMergePrefs,
  type MergeMethod,
} from "@/git-action-menu/mergePrefs.js";
import { MergeAgentCreditsOption } from "@/git-action-menu/MergeAgentCreditsOption.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

const describe = (error: GitHubError) => error.message;
const METHOD_LABEL: Record<MergeMethod, string> = {
  squash: "Squash and merge",
  merge: "Create a merge commit",
  rebase: "Rebase and merge",
};

function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function MergePullRequestDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  pullRequest,
  onMerged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  pullRequest: GitHubPullRequest;
  onMerged: () => void;
}) {
  const { gitService } = useServices();
  const projectKey = workspaceIdentity?.trim() || workspacePath;
  const [options, setOptions] = useState<GitHubMergeOptions | null>(null);
  const [method, setMethod] = useState<MergeMethod>("squash");
  const [deleteBranch, setDeleteBranch] = useState(false);
  // Row 3050: the project's remembered choice wins over the Settings → Git default.
  const settings = useOptionalSettingsSnapshot();
  const defaultRemoveCredits = settings?.gitWorkflow?.removeAgentCreditsOnMerge === true;
  const [removeCredits, setRemoveCredits] = useState(false);
  const [autoMergeConfirm, setAutoMergeConfirm] = useState(false);
  const [includeStack, setIncludeStack] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setOptions(null);
    setAutoMergeConfirm(false);
    let cancelled = false;
    void gitService
      .getMergeOptions({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((result) => {
        if (cancelled) return;
        const prefs = loadMergePrefs(browserStorage(), projectKey);
        if (!result.ok) {
          setError(describe(result.error));
          setOptions({ methods: allowedMergeMethods(undefined), deleteBranchOnMerge: false });
          setMethod(defaultMergeMethod(allowedMergeMethods(undefined), prefs.method));
        } else {
          const allowed = allowedMergeMethods(result.value.methods);
          setOptions({ ...result.value, methods: allowed });
          setMethod(defaultMergeMethod(allowed, prefs.method));
        }
        setDeleteBranch(prefs.deleteBranch ?? false);
        setRemoveCredits(prefs.removeAgentCredits ?? defaultRemoveCredits);
      })
      .catch((nextError) => !cancelled && setError(getErrorMessage(nextError)));
    return () => {
      cancelled = true;
    };
  }, [defaultRemoveCredits, gitService, open, projectKey, workspaceIdentity, workspacePath]);

  const submit = async () => {
    if (!pullRequest.headSha) return;
    setPending(true);
    setError(null);
    try {
      const merged = await gitService.mergePullRequest({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number: pullRequest.number,
        method,
        headSha: pullRequest.headSha,
        removeAgentCredits: removeCredits,
      });
      if (!merged.ok) {
        setError(describe(merged.error));
        return;
      }
      saveMergePrefs(browserStorage(), projectKey, { method, deleteBranch, removeAgentCredits: removeCredits });
      toast(`Merged pull request #${pullRequest.number} into ${pullRequest.baseRefName}.`);
      if (deleteBranch && !options?.deleteBranchOnMerge) {
        const deleted = await gitService.deleteRemoteBranch({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          branch: pullRequest.headRefName,
        });
        if (!deleted.ok) toast(`The branch was not deleted: ${describe(deleted.error)}`, { variant: "warning" });
      }
      onOpenChange(false);
      onMerged();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  const enableAutoMerge = async () => {
    if (!pullRequest.headSha || typeof gitService.enablePullRequestAutoMerge !== "function") return;
    setPending(true);
    setError(null);
    try {
      const result = await gitService.enablePullRequestAutoMerge({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number: pullRequest.number,
        method,
        headSha: pullRequest.headSha,
        ...(includeStack ? { includeStack: true } : {}),
      });
      if (!result.ok) {
        setError(describe(result.error));
        return;
      }
      saveMergePrefs(browserStorage(), projectKey, { method, deleteBranch, removeAgentCredits: removeCredits });
      toast(`Enabled auto-merge on pull request #${pullRequest.number}.`);
      setAutoMergeConfirm(false);
      onOpenChange(false);
      onMerged();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  const headShort = pullRequest.headSha ? pullRequest.headSha.slice(0, 7) : null;

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-md gap-4" data-testid="git-merge-pr-dialog">
        <DialogHeader>
          <DialogTitle>Merge pull request #{pullRequest.number}</DialogTitle>
          <DialogDescription>
            Merges <code>{pullRequest.headRefName}</code>
            {headShort ? <> (<code title={pullRequest.headSha ?? undefined}>{headShort}</code>)</> : null} into{" "}
            <code data-testid="git-merge-pr-base">{pullRequest.baseRefName}</code> on GitHub.
            GitHub refuses the merge if the branch changed since you saw it.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Merge method">
          {(options?.methods ?? []).map((candidate) => (
            <label key={candidate} className="flex items-center gap-2 text-ui-base text-foreground">
              <input
                type="radio"
                name="git-merge-method"
                value={candidate}
                checked={method === candidate}
                disabled={pending || autoMergeConfirm}
                data-testid={`git-merge-method-${candidate}`}
                onChange={() => setMethod(candidate)}
              />
              {METHOD_LABEL[candidate]}
            </label>
          ))}
          {!options ? <p className="text-ui-sm text-foreground-subtle">Checking which methods the repository allows…</p> : null}
        </div>
        <MergeAgentCreditsOption
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          number={pullRequest.number}
          method={method}
          checked={removeCredits}
          onCheckedChange={setRemoveCredits}
          disabled={pending || autoMergeConfirm}
        />
        {options?.deleteBranchOnMerge ? (
          <p className="text-ui-sm text-foreground-subtle">GitHub deletes the branch after merging.</p>
        ) : (
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox checked={deleteBranch} disabled={pending || autoMergeConfirm} onCheckedChange={(checked) => setDeleteBranch(checked === true)} data-testid="git-merge-delete-branch" />
            Delete the branch on GitHub after merging
          </label>
        )}
        {autoMergeConfirm && pullRequest.headSha ? (
          <div className="rounded-md border border-border bg-surface p-2.5 text-ui-sm text-foreground" data-testid="git-auto-merge-pr-confirm-box">
            Enable GitHub auto-merge for <strong>#{pullRequest.number}</strong> using{" "}
            <strong>{METHOD_LABEL[method]}</strong> when required checks pass, pinned to commit{" "}
            <code title={pullRequest.headSha}>{pullRequest.headSha}</code>? GitHub uses the repository&apos;s default merge commit message for auto-merge.
            <label className="mt-2 flex items-center gap-2 text-ui-base">
              <Checkbox checked={includeStack} disabled={pending} onCheckedChange={(checked) => setIncludeStack(checked === true)} data-testid="git-auto-merge-include-stack" />
              Include the pull requests stacked on this one (GitHub native stack auto-merge)
            </label>
          </div>
        ) : null}
        {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
        <DialogFooter>
          {autoMergeConfirm ? (
            <>
              <Button type="button" variant="ghost" disabled={pending} onClick={() => setAutoMergeConfirm(false)}>
                Back
              </Button>
              <Button type="button" disabled={pending || !pullRequest.headSha} onClick={() => void enableAutoMerge()} data-testid="git-auto-merge-pr-confirm">
                {pending ? <LoaderIcon className="animate-spin" /> : <GitMergeIcon />}
                Confirm auto-merge
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              {typeof gitService.enablePullRequestAutoMerge === "function" ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending || !options || options.methods.length === 0 || !pullRequest.headSha}
                  onClick={() => {
                    setError(null);
                    setAutoMergeConfirm(true);
                  }}
                  data-testid="git-auto-merge-pr-button"
                >
                  Enable auto-merge…
                </Button>
              ) : null}
              <Button type="button" disabled={pending || !options || options.methods.length === 0 || !pullRequest.headSha} onClick={() => void submit()} data-testid="git-merge-pr-confirm">
                {pending ? <LoaderIcon className="animate-spin" /> : <GitMergeIcon />}
                Merge
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
