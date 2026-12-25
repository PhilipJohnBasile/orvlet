// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { GitHubPullRequest, GitRepositorySummary } from "@orvlet/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { CreatePullRequestDialog } from "@/GitPanePullRequest.js";
import { sendTextToTaskComposer } from "@/git-action-menu/fixChecksToComposer.js";
import { useGitHubPullRequest } from "@/git-action-menu/useGitHubPullRequest.js";
import { LocationStrip } from "@/location-strip/LocationStrip.js";
import { WorktreeSegment } from "@/location-strip/WorktreeSegment.js";
import { MergePullRequestDialog, type MergeMethod } from "@/location-strip/MergePullRequestDialog.js";
import { loadMergePrefs, saveMergePrefs } from "@/git-action-menu/mergePrefs.js";
import {
  summariseChecks,
  type LocationStepId,
  type LocationStripPullRequestInput,
} from "@/location-strip/locationStripModel.js";

function remoteNameOf(trackingBranchName: string | null): string {
  const slash = trackingBranchName?.indexOf("/") ?? -1;
  return trackingBranchName && slash > 0 ? trackingBranchName.slice(0, slash) : "origin";
}

/**
 * The header's location strip for a Git workspace (specs/location-strip.md). Every step runs from
 * the user's click: Publish/Push use the existing Git push, Sync is a fast-forward-only pull, Open
 * PR opens the create confirmation, Fix with agent puts the failing checks in the composer
 * unsent, Ready for review and Merge call GitHub only after the click (Merge after a dialog).
 * The pull request is read once per branch change and per Git refresh, never on an interval.
 */
export function WorkspaceLocationStrip({
  projectName,
  workspaceName,
  workspacePath,
  workspaceIdentity,
  taskId = null,
  gitSummary: parentSummary,
  onRefreshGit,
}: {
  projectName: string;
  workspaceName: string;
  workspacePath: string;
  workspaceIdentity?: string;
  taskId?: string | null;
  gitSummary: GitRepositorySummary;
  onRefreshGit: () => void;
}) {
  const { gitService } = useServices();
  const { settings } = useSettings();
  const worktreeListAlways = normalizeAppearancePreferences(settings?.appearancePreferences).worktreeList === "always" && parentSummary.isRepository;
  // A step re-reads the repository summary itself, so the strip settles on its own result even when the
  // shared Git state has not refreshed yet; the shared state supersedes it as soon as it changes.
  const [fresh, setFresh] = useState<GitRepositorySummary | null>(null);
  const parentKey = `${parentSummary.branchName}|${parentSummary.trackingBranchName}|${parentSummary.ahead}|${parentSummary.behind}`;
  useEffect(() => setFresh(null), [parentKey]);
  const gitSummary = fresh ?? parentSummary;
  const identity = workspaceIdentity?.trim() ? { workspaceIdentity } : {};
  const branch = gitSummary.headRefType === "branch" ? gitSummary.branchName : null;
  const published = Boolean(gitSummary.trackingBranchName);
  const [baseRef, setBaseRef] = useState<string | null>(null);
  const [changeCount, setChangeCount] = useState<number | undefined>(undefined);
  const [createOpen, setCreateOpen] = useState(false);
  const [mergeTarget, setMergeTarget] = useState<GitHubPullRequest | null>(null);
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);

  const eligible = gitSummary.isRepository && Boolean(branch) && published;
  const pr = useGitHubPullRequest({ workspacePath, workspaceIdentity, open: eligible, poll: false });
  const { refresh: refreshPullRequest } = pr;

  useEffect(() => {
    if (!gitSummary.isRepository || !branch) return;
    let cancelled = false;
    void gitService
      .getBranchComparison({ workspacePath, ...identity })
      .then((comparison) => {
        if (cancelled) return;
        // A published feature branch tracks its own remote ref; the base is then the remote's default branch.
        if (comparison.defaultBase) {
          setBaseRef(comparison.defaultBase.ref);
          setChangeCount(comparison.defaultBase.commitsAhead);
          return;
        }
        setBaseRef(comparison.baseRef);
        setChangeCount(comparison.baseRef ? comparison.changes.length : undefined);
      })
      .catch((error: unknown) => {
        logger.warn("[LocationStrip] branch comparison failed", { message: getErrorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
    // identity is derived from workspaceIdentity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branch, gitService, gitSummary.ahead, gitSummary.isRepository, published, workspaceIdentity, workspacePath]);

  // One read per Git state change, so a push or sync updates the Remote and Pull request values.
  useEffect(() => {
    if (eligible) void refreshPullRequest();
  }, [eligible, gitSummary.ahead, gitSummary.behind, refreshPullRequest]);

  const reload = useCallback(() => {
    onRefreshGit();
    void refreshPullRequest();
    void gitService
      .getRepositorySummary({ workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}) })
      .then(setFresh)
      .catch((error: unknown) => logger.warn("[LocationStrip] summary refresh failed", { message: getErrorMessage(error) }));
  }, [gitService, onRefreshGit, refreshPullRequest, workspaceIdentity, workspacePath]);

  const fail = useCallback((what: string, error: unknown) => {
    logger.warn(`[LocationStrip] ${what} failed`, { message: getErrorMessage(error) });
    toast(`${what} failed: ${getErrorMessage(error)}`, { variant: "warning" });
  }, []);

  const runStep = useCallback(
    (stepId: LocationStepId) => {
      const request = { workspacePath, ...identity };
      if (stepId === "publish" || stepId === "push") {
        void gitService
          .push(request)
          .then((result) => {
            toast(`Pushed ${result.trackingBranchName?.trim() || result.branchName?.trim() || "branch"}.`);
            reload();
          })
          .catch((error: unknown) => fail("Push", error));
      } else if (stepId === "sync") {
        const target = { ...request, remoteName: remoteNameOf(gitSummary.trackingBranchName) };
        void gitService
          .inspectBatchRepository(target)
          .then((plan) =>
            gitService.runBatchRepository({
              ...target,
              action: "pull",
              expectedRepositoryId: plan.repositoryId,
              expectedStateHash: plan.stateHash,
            }),
          )
          .then((result) => {
            toast(result.message, result.status === "completed" ? undefined : { variant: "warning" });
            reload();
          })
          .catch((error: unknown) => fail("Sync", error));
      } else if (stepId === "open-pr") {
        setCreateOpen(true);
      } else if (stepId === "fix-with-agent" && pr.pullRequest) {
        void gitService
          .getFailingChecksDraft({ ...request, number: pr.pullRequest.number })
          .then((draft) => {
            if (!draft.ok) {
              toast(draft.error.message, { variant: "warning" });
              return;
            }
            const target = sendTextToTaskComposer({ workspacePath, workspaceIdentity, taskId, text: draft.value.text });
            toast(
              target === "composer"
                ? "Added the failing checks to the task. Edit it, then send."
                : "Put the failing checks in the new-task draft. Edit it, then send.",
            );
          })
          .catch((error: unknown) => fail("Fix with agent", error));
      } else if (stepId === "ready-for-review" && pr.pullRequest) {
        const number = pr.pullRequest.number;
        void gitService
          .markPullRequestReady({ ...request, number })
          .then((result) => {
            if (!result.ok) {
              toast(result.error.message, { variant: "warning" });
              return;
            }
            toast(`Pull request #${number} is ready for review.`);
            reload();
          })
          .catch((error: unknown) => fail("Ready for review", error));
      } else if (stepId === "merge" && pr.pullRequest) {
        setMergeError(null);
        setMergeTarget(pr.pullRequest);
      }
    },
    // identity is derived from workspaceIdentity
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fail, gitService, gitSummary.trackingBranchName, pr.pullRequest, reload, taskId, workspaceIdentity, workspacePath],
  );

  const confirmMerge = useCallback(
    (method: MergeMethod, headSha: string, removeAgentCredits: boolean) => {
      if (!mergeTarget) return;
      setMerging(true);
      setMergeError(null);
      void gitService
        .mergePullRequest({ workspacePath, ...identity, number: mergeTarget.number, method, headSha, removeAgentCredits })
        .then((result) => {
          if (!result.ok) {
            setMergeError(result.error.message);
            return;
          }
          try {
            const key = workspaceIdentity?.trim() || workspacePath;
            const storage = globalThis.localStorage ?? null;
            saveMergePrefs(storage, key, { ...loadMergePrefs(storage, key), removeAgentCredits });
          } catch {
            // Storage can be blocked; the choice is then simply not remembered.
          }
          toast(
            result.value.removedCredits?.length
              ? `Merged pull request #${mergeTarget.number}; removed ${result.value.removedCredits.length} agent credit line${result.value.removedCredits.length === 1 ? "" : "s"} from the commit message.`
              : `Merged pull request #${mergeTarget.number}.`,
          );
          setMergeTarget(null);
          reload();
        })
        .catch((error: unknown) => setMergeError(getErrorMessage(error)))
        .finally(() => setMerging(false));
    },
    // identity is derived from workspaceIdentity
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [gitService, mergeTarget, reload, workspaceIdentity, workspacePath],
  );

  const pullRequestInput = useMemo((): LocationStripPullRequestInput | null | undefined => {
    if (!eligible || !pr.loadedAt) return undefined;
    if (!pr.pullRequest) return pr.status?.method ? null : undefined;
    return {
      number: pr.pullRequest.number,
      state: pr.pullRequest.state,
      isDraft: pr.pullRequest.isDraft,
      mergeable: pr.pullRequest.mergeable,
      checks: summariseChecks(pr.checks.map((check) => check.state)),
    };
  }, [eligible, pr.checks, pr.loadedAt, pr.pullRequest, pr.status?.method]);

  if (!gitSummary.isRepository) return null;
  return (
    <>
      <LocationStrip
        className="hidden @[82rem]/workspace-header:flex"
        onStep={runStep}
        input={{
          projectName,
          workspaceName,
          branch,
          checkoutPath: workspacePath,
          baseRef,
          ...(changeCount !== undefined ? { commitsAheadOfBase: changeCount } : {}),
          remote: {
            hasRemote: true,
            published,
            ahead: gitSummary.ahead,
            behind: gitSummary.behind,
          },
          ...(pullRequestInput !== undefined ? { pullRequest: pullRequestInput } : {}),
        }}
      />
      {worktreeListAlways ? <WorktreeSegment workspacePath={workspacePath} {...(workspaceIdentity ? { workspaceIdentity } : {})} /> : null}
      <CreatePullRequestDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        workspacePath={workspacePath}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
        branchName={branch}
        onCreated={reload}
      />
      <MergePullRequestDialog
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        pullRequest={mergeTarget}
        pending={merging}
        error={mergeError}
        onCancel={() => setMergeTarget(null)}
        onConfirm={confirmMerge}
      />
    </>
  );
}
