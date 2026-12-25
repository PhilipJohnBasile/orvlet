import { useCallback, useEffect, useState } from "react";
import {
  branchStackChain,
  type GitBranchStackPullRequestsResult,
  type GitBranchStackRestackPlan,
  type GitBranchStackState,
} from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";
import { GitBranchStackBranchList, GitBranchStackStaleLinks } from "./GitBranchStackBranchList.js";
import { GitBranchStackOperationPanel } from "./GitBranchStackOperationPanel.js";
import {
  GitBranchStackPullRequestDialog,
  GitBranchStackPullRequestResult,
} from "./GitBranchStackPullRequestDialog.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const loadState = (service: IGitService, workspacePath: string, workspaceIdentity?: string) =>
  service.getBranchStackState({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  });

/** Explicit local branch-parent graph and safe, journaled descendant restacks (specs/git-branch-stacks.md). */
export function GitBranchStacksPane({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const resource = useGitWorkbenchResource<GitBranchStackState>(
    workspacePath,
    loadState,
    workspaceIdentity,
  );
  const operation = resource.data?.operation ?? null;
  const active = operation && !["completed", "aborted"].includes(operation.status);
  const confirm = useConfirmDialog();
  const [rootBranch, setRootBranch] = useState("");
  const [plan, setPlan] = useState<GitBranchStackRestackPlan | null>(null);
  const [planError, setPlanError] = useState("");
  const [prDialogOpen, setPrDialogOpen] = useState(false);
  const [prDraft, setPrDraft] = useState(true);
  const [prResult, setPrResult] = useState<GitBranchStackPullRequestsResult | null>(null);

  useEffect(() => {
    const branches = resource.data?.branches ?? [];
    const selectedRoot = branches.find((branch) => branch.branch === rootBranch);
    const hasChildren = branches.some((item) => item.parentBranch === rootBranch);
    if (
      !selectedRoot ||
      (!hasChildren &&
        branches.some((branch) => branches.some((item) => item.parentBranch === branch.branch)))
    ) {
      const firstParent = branches.find((branch) =>
        branches.some((item) => item.parentBranch === branch.branch),
      );
      setRootBranch(firstParent?.branch ?? branches[0]?.branch ?? "");
    }
  }, [resource.data, rootBranch]);

  useEffect(() => {
    setPlan(null);
    setPlanError("");
    setPrResult(null);
    setPrDialogOpen(false);
  }, [workspaceIdentity, workspacePath]);

  const preview = useCallback(async () => {
    if (!rootBranch) return;
    setPlan(null);
    setPlanError("");
    try {
      setPlan(
        await resource.gitService.previewBranchStackRestack({
          workspacePath,
          rootBranch,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        }),
      );
    } catch (error) {
      setPlanError(getErrorMessage(error));
    }
  }, [resource.gitService, rootBranch, workspaceIdentity, workspacePath]);

  const setParent = async (branch: GitBranchStackState["branches"][number], nextParent: string) => {
    const parentBranch = nextParent || null;
    const expectedParentHeadCommitId = parentBranch
      ? (resource.data?.branches.find((entry) => entry.branch === parentBranch)?.headCommitId ??
        null)
      : null;
    const result = await resource.run(
      (service, path, identity) =>
        service.setBranchStackParent({
          workspacePath: path,
          branch: branch.branch,
          parentBranch,
          expectedHeadCommitId: branch.headCommitId,
          expectedParentHeadCommitId,
          ...(identity ? { workspaceIdentity: identity } : {}),
        }),
      () => `Saved parent for ${branch.branch}.`,
    );
    if (result) {
      setPlan(null);
      setPrResult(null);
    }
  };

  const start = async () => {
    if (!plan) return;
    const accepted = await confirm({
      title: `Restack ${plan.steps.length} dependent branch${plan.steps.length === 1 ? "" : "es"}?`,
      description:
        "Orvlet will save recovery refs for every branch being rewritten, then rebase each child onto its updated parent. Nothing is pushed. Changes must be committed or stashed first.",
      confirmLabel: "Start restack",
      testId: "git-branch-stack-start-confirm",
    });
    if (!accepted) return;
    const result = await resource.run(
      (service, path, identity) =>
        service.startBranchStackRestack({
          workspacePath: path,
          plan,
          confirmed: true,
          ...(identity ? { workspaceIdentity: identity } : {}),
        }),
      (next) => next.message,
    );
    if (result) setPlan(null);
  };

  const removeStaleLink = async (branch: string) => {
    const result = await resource.run(
      (service, path, identity) =>
        service.setBranchStackParent({
          workspacePath: path,
          branch,
          parentBranch: null,
          expectedHeadCommitId: null,
          expectedParentHeadCommitId: null,
          ...(identity ? { workspaceIdentity: identity } : {}),
        }),
      () => "Removed the stale parent link.",
    );
    if (result) {
      setPlan(null);
      setPrResult(null);
    }
  };

  const control = async (action: "continue" | "abort") => {
    if (
      !operation ||
      !["conflicts", "interrupted", "recovery-required", "running"].includes(operation.status)
    )
      return;
    if (action === "abort") {
      const accepted = await confirm({
        title: "Abort this branch restack?",
        description:
          "Git restores the branch currently being rebased. Branches restacked in earlier steps stay in place; all recovery refs are kept.",
        confirmLabel: "Abort restack",
        confirmVariant: "destructive",
        testId: "git-branch-stack-abort-confirm",
      });
      if (!accepted) return;
    }
    const result = await resource.run(
      (service, path, identity) =>
        service.controlBranchStackRestack({
          workspacePath: path,
          operationId: operation.operationId,
          action,
          confirmed: true,
          ...(identity ? { workspaceIdentity: identity } : {}),
        }),
      (next) => next.message,
    );
    if (result?.status === "completed" || result?.status === "aborted") setPlan(null);
  };

  const prChain = resource.data ? branchStackChain(resource.data.branches, rootBranch) : [];

  const openPullRequests = async () => {
    const result = await resource.run(
      (service, path, identity) =>
        service.openBranchStackPullRequests({
          workspacePath: path,
          rootBranch,
          draft: prDraft,
          confirmed: true,
          ...(identity ? { workspaceIdentity: identity } : {}),
        }),
      (next) => next.message,
      { reload: false },
    );
    if (result) {
      setPrResult(result);
      setPrDialogOpen(false);
    }
  };

  return (
    <section
      aria-label="Branch stacks"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground"
      data-testid="git-branch-stacks-pane"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-ui-lg font-medium">Branch stacks</h2>
          <p className="mt-1 text-ui-caption text-foreground-subtle">
            Set an explicit parent for each local branch, then restack its descendants after the
            parent moves.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={resource.loading || resource.busy}
          onClick={() => void resource.refresh()}
        >
          Refresh
        </Button>
      </div>
      {resource.error ? (
        <p role="alert" className="break-words text-danger">
          {resource.error}
        </p>
      ) : null}
      {resource.notice ? (
        <p role="status" className="break-words text-success">
          {resource.notice}
        </p>
      ) : null}
      {resource.loading && !resource.data ? (
        <p className="text-foreground-subtle">Loading local branches…</p>
      ) : null}
      {resource.data?.graphError ? (
        <p
          role="alert"
          className="break-words rounded-md border border-warning/40 bg-warning/5 p-3 text-warning"
        >
          {resource.data.graphError} Remove or replace the affected saved parent link before
          restacking.
        </p>
      ) : null}
      {resource.data?.branches.length ? (
        <GitBranchStackBranchList
          branches={resource.data.branches}
          busy={resource.busy}
          active={Boolean(active)}
          onSetParent={(branch, parent) => void setParent(branch, parent)}
        />
      ) : null}
      {resource.data?.staleLinks.length ? (
        <GitBranchStackStaleLinks
          links={resource.data.staleLinks}
          busy={resource.busy}
          active={Boolean(active)}
          onRemove={(branch) => void removeStaleLink(branch)}
        />
      ) : null}
      {resource.data?.branches.length ? (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border p-3">
          <label className="flex min-w-48 flex-1 flex-col gap-1 text-ui-caption text-foreground-subtle">
            Parent to restack
            <Select disabled={resource.busy || Boolean(active)} value={rootBranch} onValueChange={(nextValue) => {
                setRootBranch(nextValue);
                setPlan(null);
              }}>
<SelectTrigger size="default" className="h-7" aria-label="Parent to restack">
<SelectValue />
</SelectTrigger>
<SelectContent>
              {resource.data.branches.map((branch) => (
                <SelectItem value={branch.branch} key={branch.branch}>
                  {branch.branch}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
          </label>
          <Button
            size="sm"
            disabled={resource.busy || Boolean(active) || Boolean(resource.data.graphError)}
            onClick={() => void preview()}
          >
            Preview restack
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-testid="git-branch-stack-open-prs"
            disabled={
              resource.busy ||
              Boolean(active) ||
              Boolean(resource.data.graphError) ||
              prChain.length === 0
            }
            onClick={() => {
              setPrResult(null);
              setPrDialogOpen(true);
            }}
          >
            Open stack pull requests…
          </Button>
        </div>
      ) : null}
      {planError ? (
        <p role="alert" className="break-words text-danger">
          {planError}
        </p>
      ) : null}
      {plan ? (
        <div
          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3"
          data-testid="git-branch-stack-preview"
        >
          <div>
            <h3 className="font-medium">Restack preview from {plan.rootBranch}</h3>
            <p className="mt-1 text-ui-caption text-foreground-subtle">
              Pinned branch heads and saved parent links will be checked again before Git changes a
              branch.
            </p>
          </div>
          <ol className="flex flex-col gap-2">
            {plan.steps.map((step) => (
              <li
                key={step.branch}
                className="rounded-md border border-border p-2"
                data-testid="git-branch-stack-step"
              >
                <p className="font-medium">
                  {step.branch} → {step.parentBranch}
                </p>
                <p className="font-mono text-ui-caption text-foreground-subtle">
                  {step.commits.length} commit{step.commits.length === 1 ? "" : "s"} · from{" "}
                  {step.baseCommitId.slice(0, 12)} onto{" "}
                  {step.expectedParentHeadCommitId.slice(0, 12)}
                </p>
                {step.commits.length ? (
                  <ul className="mt-1 list-disc pl-5 text-ui-caption text-foreground-subtle">
                    {step.commits.map((commit) => (
                      <li key={commit.commitId}>
                        {commit.shortId} {commit.subject}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-ui-caption text-foreground-subtle">No commits to replay</p>
                )}
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={resource.busy} onClick={() => void start()}>
              Restack {plan.steps.length} branches
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={resource.busy}
              onClick={() => setPlan(null)}
            >
              Cancel preview
            </Button>
          </div>
        </div>
      ) : null}
      {prResult ? <GitBranchStackPullRequestResult result={prResult} /> : null}
      <GitBranchStackPullRequestDialog
        open={prDialogOpen}
        rootBranch={rootBranch}
        chain={prChain}
        draft={prDraft}
        busy={resource.busy}
        error={resource.error}
        onDraftChange={setPrDraft}
        onOpenChange={setPrDialogOpen}
        onOpen={() => void openPullRequests()}
      />
      <GitBranchStackOperationPanel
        operation={operation}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
        busy={resource.busy}
        onControl={(action) => void control(action)}
      />
    </section>
  );
}
