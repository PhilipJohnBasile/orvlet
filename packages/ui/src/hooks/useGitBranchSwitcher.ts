import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  GitBranchMutationResult,
  GitRemoteBranch,
  GitLocalBranchListResult,
  GitRepositorySummary,
} from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { notifyMissingWorktreeFolder } from "@/git-branch-switcher/missingWorktreeToast.js";
import {
  buildGitBranchAutoCommitMessage,
  getPrimaryGitBranchIssue,
  resolveGitBranchIssueMessageId,
  resolveGitBranchSuccessMessageId,
  summarizeGitBranchIssuePaths,
} from "@/git-branch-switcher/display.js";
import {
  buildGitBranchSwitchAssistState,
  formatGitBranchIssuePathList,
  hasGitCommitIdentity,
  type GitBranchSwitchAssistDialogStep,
  type GitBranchSwitchAssistState,
} from "@/git-branch-switcher/switchAssist.js";
import { useRemoteBranches } from "@/hooks/useRemoteBranches.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";

interface UseGitBranchSwitcherOptions {
  workspacePath: string;
  workspaceIdentity?: string;
  // gitSummary is the real source of HEAD (returned in real time by the document watcher); enter its current branch/HEAD type,
  // Used to clear potentially stale local branch snapshots when the underlying HEAD changes.
  currentBranchName: string | null;
  headRefType: GitRepositorySummary["headRefType"];
  onRefreshGit: () => void;
}

export function useGitBranchSwitcher({
  workspacePath,
  workspaceIdentity,
  currentBranchName,
  headRefType,
  onRefreshGit,
}: UseGitBranchSwitcherOptions) {
  const { gitService } = useServices();
  const repository = useMemo(() => ({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }), [workspaceIdentity, workspacePath]);
  const { intl, locale } = useOrvletIntl();
  const numberFormatter = new Intl.NumberFormat(locale);
  const [open, setOpen] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createBranchName, setCreateBranchName] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  const [commitError, setCommitError] = useState<string | null>(null);
  const [switchAssistStep, setSwitchAssistStep] = useState<GitBranchSwitchAssistDialogStep | null>(
    null,
  );
  const [switchAssistState, setSwitchAssistState] = useState<GitBranchSwitchAssistState | null>(
    null,
  );
  const [branchesResult, setBranchesResult] = useState<GitLocalBranchListResult | null>(null);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const { remoteBranches, setRemoteBranches, fetchState, setFetchState, fetchRemotes } = useRemoteBranches(gitService, workspacePath, workspaceIdentity);
  const [mutationPending, setMutationPending] = useState(false);

  const resetSwitchAssistState = useCallback(() => {
    setSwitchAssistStep(null);
    setSwitchAssistState(null);
    setCommitMessage("");
    setCommitError(null);
  }, []);

  const loadBranches = useCallback(async () => {
    setLoadingBranches(true);

    try {
      const [nextResult, nextRemotes] = await Promise.all([
        gitService.getLocalBranches(repository),
        gitService.getRemoteBranches(repository).catch(() => null),
      ]);
      setBranchesResult(nextResult);
      if (nextRemotes) setRemoteBranches(nextRemotes);
    } catch (error: unknown) {
      const message = getErrorMessage(error);
      logger.warn("[GitBranchSwitcher] Read Local Branch Failure", {
        workspacePath,
        error: message,
      });
      toast(
        intl.formatMessage({ id: "git.branchSwitcher.error.requestFailed" }, { error: message }),
      );
    } finally {
      setLoadingBranches(false);
    }
  }, [repository, gitService, intl, workspaceIdentity, workspacePath]);

  useEffect(() => {
    setOpen(false);
    setCreateDialogOpen(false);
    setCreateBranchName("");
    setBranchesResult(null);
    setRemoteBranches(null);
    setFetchState({ pending: false, result: null });
    resetSwitchAssistState();
  }, [resetSwitchAssistState, workspaceIdentity, workspacePath]);

  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    // Key business logic: once gitSummary's HEAD changes (for example, an external command switching branches; the watcher returns it in real time),
    // Clear the local branch snapshot cached when the dropdown was last opened, allowing the label below to fall back to gitSummary.branchName.
    // otherwise the old value of branchesResult.currentBranchName will permanently mask the real branch name and appear "switch unchanged".
    // Note: only local UI state is reset here, with no update / RPC, avoiding reintroducing the refresh<->watcher feedback loop.
    if (openRef.current) {
      // The dropdown displays real-time lists when opened, not empty, so the lists do not flash; the next opening after closing will call loadBranches to pull them again.
      return;
    }
    setBranchesResult(null);
  }, [currentBranchName, headRefType]);

  useEffect(() => {
    if (!open) {
      return;
    }

    // Key business logic: the branch lists are re-read once every start, avoiding a re-read of the old snapshot from the last opening after a successful switch.
    void loadBranches();
  }, [loadBranches, open]);

  const notifyMutationFailure = useCallback(
    (result: GitBranchMutationResult) => {
      const issue = getPrimaryGitBranchIssue(result.issues);
      const messageId = resolveGitBranchIssueMessageId(issue);
      if (!issue) {
        toast(intl.formatMessage({ id: "git.branchSwitcher.error.unknown" }));
        return;
      }

      if (issue.code === "worktree-folder-missing" && messageId) {
        notifyMissingWorktreeFolder({ intl, gitService, ...repository, messageId, folder: issue.detail ?? "", reload: loadBranches });
        return;
      }

      if (messageId) {
        const { visiblePaths, remainingCount } = summarizeGitBranchIssuePaths(issue.paths);
        const extraPaths =
          remainingCount > 0
            ? intl.formatMessage(
                { id: "git.branchSwitcher.error.moreFiles" },
                { count: numberFormatter.format(remainingCount) },
              )
            : "";
        toast(
          intl.formatMessage(
            { id: messageId },
            {
              branchName: issue.detail ?? result.branchName ?? "",
              paths: formatGitBranchIssuePathList(locale, visiblePaths),
              extraPaths,
            },
          ),
        );
        return;
      }

      const fallbackMessage = issue.detail?.trim() || issue.message.trim();
      toast(
        fallbackMessage.length > 0
          ? fallbackMessage
          : intl.formatMessage({ id: "git.branchSwitcher.error.unknown" }),
      );
    },
    [gitService, intl, loadBranches, locale, numberFormatter, repository],
  );

  const prepareSwitchAssistState = useCallback(
    async (result: GitBranchMutationResult): Promise<boolean> => {
      const nextSwitchAssistState = await buildGitBranchSwitchAssistState({
        gitService,
        ...repository,
        result,
      });
      if (!nextSwitchAssistState) {
        return false;
      }

      // Key business logic: overwrite blocking no longer shows a toast directly; instead, it becomes a failure card -> submit -> automatic retry switch flow.
      // This lets users first see the file that is actually affected, then decide whether to submit the current change to continue.
      setOpen(false);
      setCreateDialogOpen(false);
      setCommitError(null);
      setCommitMessage("");
      setSwitchAssistState(nextSwitchAssistState);
      setSwitchAssistStep("blocked");
      return true;
    },
    [gitService, repository],
  );

  const handleMutationResult = useCallback(
    async (result: GitBranchMutationResult, actionLabel: string) => {
      if (!result.ok) {
        logger.warn("[GitBranchSwitcher] Changes are blocked", {
          workspacePath,
          action: result.action,
          branchName: result.branchName,
          issues: result.issues.map((issue) => issue.code),
        });
        if (await prepareSwitchAssistState(result)) {
          return;
        }
        notifyMutationFailure(result);
        return;
      }

      const successMessageId = resolveGitBranchSuccessMessageId(result);
      if (successMessageId && result.branchName) {
        toast(intl.formatMessage({ id: successMessageId }, { branchName: result.branchName }));
      }

      logger.info(`[GitBranchSwitcher] ${actionLabel}success`, {
        workspacePath,
        branchName: result.branchName,
        action: result.action,
        didChange: result.didChange,
        created: result.created,
      });

      setOpen(false);
      setCreateDialogOpen(false);
      setCreateBranchName("");
      resetSwitchAssistState();
      setBranchesResult((current) =>
        current
          ? {
              ...current,
              currentBranchName: result.summary.branchName,
              headRefType: result.summary.headRefType,
              branches: current.branches.map((branch) => ({
                ...branch,
                isCurrent:
                  result.summary.branchName !== null && branch.name === result.summary.branchName,
              })),
            }
          : current,
      );
      // Key Business Logic: Updates the overall situation only when there is real branch change Git The state.
      // Cut to the current branch no-op It’s already a successful result, but there’s no need to trigger an additional turn.
      if (result.didChange || result.created) {
        onRefreshGit();
      }
    },
    [
      intl,
      notifyMutationFailure,
      onRefreshGit,
      prepareSwitchAssistState,
      resetSwitchAssistState,
      workspacePath,
    ],
  );

  const switchBranch = useCallback(
    async (targetBranchName: string) => {
      setOpen(false);
      setMutationPending(true);

      try {
        const result = await gitService.switchBranch({
          ...repository,
          targetBranchName,
        });
        await handleMutationResult(result, "Change the branch");
      } catch (error: unknown) {
        const message = getErrorMessage(error);
        logger.warn("[GitBranchSwitcher] Changes to the branch failure", {
          workspacePath,
          targetBranchName,
          error: message,
        });
        toast(
          intl.formatMessage({ id: "git.branchSwitcher.error.requestFailed" }, { error: message }),
        );
      } finally {
        setMutationPending(false);
      }
    },
    [repository, gitService, handleMutationResult, intl, workspaceIdentity, workspacePath],
  );

  /** A remote branch: switch to the local branch of that name when there is one, else create it from the remote ref. */
  const checkoutRemoteBranch = useCallback(
    async (branch: GitRemoteBranch) => {
      if (branchesResult?.branches.some((local) => local.name === branch.name)) {
        await switchBranch(branch.name);
        return;
      }
      setOpen(false);
      setMutationPending(true);
      try {
        const result = await gitService.createBranchAndSwitch({ ...repository, branchName: branch.name, startPoint: branch.ref });
        await handleMutationResult(result, "Create and change branches");
      } catch (error: unknown) {
        toast(intl.formatMessage({ id: "git.branchSwitcher.error.requestFailed" }, { error: getErrorMessage(error) }));
      } finally {
        setMutationPending(false);
      }
    },
    [repository, branchesResult, gitService, handleMutationResult, intl, switchBranch, workspaceIdentity, workspacePath],
  );

  const createBranchAndSwitch = useCallback(async () => {
    const branchName = createBranchName.trim();
    if (branchName.length === 0) {
      toast(intl.formatMessage({ id: "git.branchSwitcher.error.invalidBranchName" }));
      return;
    }

    setMutationPending(true);

    try {
      const result = await gitService.createBranchAndSwitch({
        ...repository,
        branchName,
      });
      await handleMutationResult(result, "Create and change branches");
    } catch (error: unknown) {
      const message = getErrorMessage(error);
      logger.warn("[GitBranchSwitcher] Create and exchange branch requests fail", {
        workspacePath,
        branchName,
        error: message,
      });
      toast(
        intl.formatMessage({ id: "git.branchSwitcher.error.requestFailed" }, { error: message }),
      );
    } finally {
      setMutationPending(false);
    }
  }, [repository, createBranchName, gitService, handleMutationResult, intl, workspaceIdentity, workspacePath]);

  const openSwitchCommitDialog = useCallback(() => {
    setCommitError(null);
    setSwitchAssistStep("commit");
  }, []);

  const closeSwitchAssistDialog = useCallback(() => {
    resetSwitchAssistState();
  }, [resetSwitchAssistState]);

  const commitAndSwitchBranch = useCallback(async () => {
    if (!switchAssistState) {
      return;
    }

    if (!hasGitCommitIdentity(switchAssistState.identity)) {
      setCommitError(
        intl.formatMessage({
          id: "git.branchSwitcher.commitDialog.identityMissing",
        }),
      );
      return;
    }

    const nextCommitMessage =
      commitMessage.trim() || buildGitBranchAutoCommitMessage(switchAssistState.targetBranchName);

    setCommitError(null);
    setMutationPending(true);

    try {
      logger.info("[GitBranchSwitcher] Start submitting and re-testing shift branches", {
        workspacePath,
        targetBranchName: switchAssistState.targetBranchName,
        stagedPathCount: switchAssistState.stagePaths.length,
      });

      if (switchAssistState.stagePaths.length > 0) {
        await gitService.stagePaths({
          ...repository,
          paths: switchAssistState.stagePaths,
        });
      }
      await gitService.commit({
        ...repository,
        message: nextCommitMessage,
      });
      onRefreshGit();

      const result = await gitService.switchBranch({
        ...repository,
        targetBranchName: switchAssistState.targetBranchName,
      });
      await handleMutationResult(result, "Change after submission");
    } catch (error: unknown) {
      const message = getErrorMessage(error);
      logger.warn("[GitBranchSwitcher] Submitting and exchanging branches fail", {
        workspacePath,
        targetBranchName: switchAssistState.targetBranchName,
        error: message,
      });
      setCommitError(
        intl.formatMessage(
          { id: "git.branchSwitcher.commitDialog.error.requestFailed" },
          { error: message },
        ),
      );
    } finally {
      setMutationPending(false);
    }
  }, [
    repository,
    commitMessage,
    gitService,
    handleMutationResult,
    intl,
    onRefreshGit,
    switchAssistState,
    workspacePath,
  ]);

  return {
    open,
    setOpen,
    createDialogOpen,
    setCreateDialogOpen,
    createBranchName,
    setCreateBranchName,
    commitMessage,
    setCommitMessage,
    commitError,
    switchAssistStep,
    switchAssistState,
    branchesResult,
    remoteBranches,
    fetchState,
    fetchRemotes,
    checkoutRemoteBranch,
    loadingBranches,
    mutationPending,
    switchBranch,
    createBranchAndSwitch,
    openSwitchCommitDialog,
    closeSwitchAssistDialog,
    commitAndSwitchBranch,
  };
}
