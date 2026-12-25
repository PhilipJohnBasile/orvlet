/* eslint-disable max-lines -- GitPane currently carries the source list, diff loading, open state and file-change lookup wiring; any later split must move along Git panel functional boundaries. */
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { buildDiffLineTabSource } from "@/lib/diffLineTabSource.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { GitChangeSourceId, GitDiffHunk, GitDiffResult } from "@orvlet/shared";
import { buildGitApplyCommand, TID_GIT_PANE } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { SkeletonLines } from "@/components/ui/skeleton.js";
import { Input } from "@/components/ui/input.js";
import { ChevronDownIcon, ChevronRightIcon, FileTextIcon, FolderGit2Icon, GitMergeIcon, GitPullRequestIcon, ListIcon, ListTreeIcon, RefreshCw } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { type GitPaneFileChange, type GitPaneRepositoryState } from "@/hooks/useGitRepository.js";
import { useServices } from "@/hooks/useServices.js";
import { selectGitRepositoryFolder, useGitRepositoryFolder } from "@/hooks/useGitRepositoryFolder.js";
import { useFileContextActions } from "@/hooks/useFileContextActions.js";
import { useWorkspaceOpenInEditorTarget } from "@/hooks/useWorkspaceOpenInEditorTarget.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { joinFilePath, isAbsoluteFilePath } from "@/lib/path.js";
import {
  getDiffCacheKey,
  getErrorMessage,
  getGitPaneDiffFindContent,
  getSourceMessageId,
} from "@/GitPane/helpers.js";
import {
  GitPaneChangeCard,
  type GitPaneChangeReviewProps,
  type GitPaneDiffLineMenu,
} from "@/GitPaneChangeCard.js";
import type { DiffLineComment } from "@/DiffLineContextMenu.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { readLastSelectedEditorId } from "@/lib/editorPreference.js";
import { sendDiffCommentToTask, sendSteerTextToTask } from "@/lib/diffCommentSteer.js";
import { buildConflictResolutionMessage } from "@/lib/conflictResolutionPrompt.js";
import { GitPaneConflictBanner } from "@/GitPane/GitPaneConflictBanner.js";
import { GitPaneConflictView } from "@/GitPane/GitPaneConflictView.js";
import { useGitConflictState } from "@/GitPane/useGitConflicts.js";
import { clampReviewQuote, type ReviewComment } from "@orvlet/shared";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { toastCommentSaved, useOpenReviewComments } from "@/review/reviewCommentsOpener.js";
import { groupReviewCommentsByNormalizedPath, normalizeDiffPath } from "@/lib/diffAnnotations.js";
import { useReviewDiffJumpRequest, type ReviewDiffJumpRequest } from "@/lib/reviewDiffJump.js";
import type { DiffSavedCommentActions } from "@/GitPane/DiffSavedCommentCard.js";
import { resolveWorkspaceEditorSelection } from "@/lib/workspaceEditorSelection.js";
import {
  toHunkSelection,
  useGitHunkActionRunner,
  type GitHunkActionContext,
} from "@/GitPane/hunkActions.js";
import { branchBaseKey, readBranchBase, writeBranchBase } from "@/GitPane/branchBaseStore.js";
import { GitPaneReviewModeBar } from "@/GitPane/GitPaneReviewModeBar.js";
import { useReviewModeState } from "@/GitPane/useReviewModeState.js";
import { GitPaneReviewToolbar } from "@/GitPaneReviewToolbar.js";
import { githubViewedToPaneState, useReviewViewedSync, viewedSyncNote } from "@/GitPane/useReviewViewedSync.js";
import { GitPaneChangeReviewBar } from "@/GitPane/GitPaneChangeReviewBar.js";
import { ChangeReviewFindingsCard } from "@/GitPane/ChangeReviewFindingsCard.js";
import { useBranchNames, useFolderChangeCounts, useLastTurnChanges, useRecentCommitRange, useRevisionScope } from "@/GitPane/useReviewScopes.js";
import { GitPaneSimplifyPanel } from "@/GitPane/GitPaneSimplifyPanel.js";
import { useChangeReview } from "@/GitPane/useChangeReview.js";
import { PlanStepReviewCard } from "@/GitPane/PlanStepReviewCard.js";
import { PlanRailPane } from "@/review/PlanRailPane.js";
import { usePlanStepReviews } from "@/GitPane/usePlanStepReviews.js";
import { describeChangeReviewSource, isChangeReviewSource } from "@/lib/changeReview.js";
import { useChangeReviewOpenRequest } from "@/lib/changeReviewCommand.js";
import {
  REVIEW_EXPAND_ALL_LIMIT,
  getBrowserStorage,
  getReviewDiffFingerprint,
  getReviewTaskKey,
  getReviewViewedKey,
  hasGeneratedMarker,
  isGeneratedFilePath,
  readHideGeneratedPreference,
  readReviewViewedMap,
  resolveReviewViewedState,
  writeHideGeneratedPreference,
  writeReviewViewedMap,
  type ReviewViewedMap,
} from "@/GitPane/reviewState.js";
import {
  computeReviewProgress,
  decideKeepToggle,
  findNextUnreviewed,
  getReviewKeptKey,
  getReviewPaneShortcut,
  pruneKeptKeys,
  readReviewKeptMap,
  writeReviewKeptMap,
  type ReviewKeptMap,
} from "@/GitPane/reviewKeeps.js";
import { buildHunkAskMessage } from "@/GitPane/hunkAsk.js";
import { useReviewHunkKeys } from "@/GitPane/useReviewHunkKeys.js";
import { ReviewGuideRail } from "@/GitPane/ReviewGuideRail.js";
import { useReviewGuideRail } from "@/GitPane/useReviewGuideRail.js";
import { getGuideRailKey, type GuideRailStep } from "@/lib/reviewGuideRail.js";
import { useChangeReviewStore } from "@/lib/changeReviewStore.js";
import { toast } from "@/components/ui/toast.js";
import { GitPanePullRequest } from "@/GitPanePullRequest.js";
import { ForgeAwarePullRequest } from "@/ForgePullRequestPanel.js";
import { GitBatchButton } from "@/git-batch/GitBatchDialog.js";
import { IssueTaskButton } from "@/git-issues/IssueTaskDialog.js";
import { LinearStatusCommentCard } from "@/git-issues/LinearStatusCommentCard.js";
import { GitPaneWorktrees } from "@/GitPaneWorktrees.js";
import { GitPaneWorkspaceProviders } from "@/GitPaneWorkspaceProviders.js";
import { GitPaneBaseSync } from "@/GitPaneBaseSync.js";
import { getFileChangeFindState } from "@/GitPane/fileChangeFindSearch.js";
import { logger } from "@/logger.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { resolveTheme } from "@/useTheme.js";
import { getWorkspaceFileRelativePath } from "@/workspace-file-tree/model.js";
import {
  buildGitChangeRows,
  gitChangeFolderOf,
  type GitChangeListMode,
} from "@/lib/gitChangeRows.js";
import { GitPaneTaskFolderSection, type GitPaneTaskFolderSectionProps } from "@/GitPane/GitPaneTaskFolderSection.js";
import { GitPaneTaskFolderPanel } from "@/GitPane/GitPaneTaskFolderPanel.js";

interface GitDiffLoadState {
  loading: boolean;
  diff: GitDiffResult | null;
}

const GIT_PANE_CHANGE_ROW_ESTIMATE_PX = 32;
const GIT_PANE_CHANGE_ROW_OVERSCAN = 14;

export function GitPane({
  workspacePath: projectWorkspacePath,
  gitState: gitStateInput,
  isDesktop,
  selectedSourceId,
  fileChangeFindActiveIndex,
  fileChangeFindNavigationRequestId,
  fileChangeFindQuery,
  onFileChangeFindMatchCountChange,
  onSelectSource,
  onClose: _onClose,
  onRefresh,
  onRevealFileInTree,
  onOpenFileTab,
  onOpenCodeViewer,
  workspaceIdentity,
  workspaceRemoteSessionId,
  taskId,
  taskFolder,
  requestedCommit,
  onCommitConsumed,
}: {
  workspacePath: string;
  /** Active task; viewed marks are kept per task (specs/review-and-diff.md). */
  taskId?: string | null;
  /** Optional coordinated multi-repository task-folder workbench (specs/multi-folder-projects.md). */
  taskFolder?: GitPaneTaskFolderSectionProps;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  gitState: GitPaneRepositoryState;
  isDesktop?: boolean;
  selectedSourceId: GitChangeSourceId;
  fileChangeFindActiveIndex: number;
  fileChangeFindNavigationRequestId: number;
  fileChangeFindQuery: string;
  onFileChangeFindMatchCountChange: (count: number) => void;
  onSelectSource: (sourceId: GitChangeSourceId) => void;
  onClose: () => void;
  onRefresh: () => void;
  onRevealFileInTree?: (path: string) => void;
  /** Opens a changed file (full path) in a side-pane tab. */
  onOpenFileTab?: (path: string) => void;
  /** Opens a file in an app tab; the diff line menu's Open with > New tab uses it (row 1786). */
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  /**
   * A workspace-scoped request from a host commit link (specs/review-and-diff.md). The pane owns
   * commit selection; a request for another workspace or an older request is ignored.
   */
  requestedCommit?: { workspaceKey: string; repositoryPath: string; remoteSessionId?: string; commit: string; requestId: number } | null;
  onCommitConsumed?: (requestId: number) => void;
}) {
  const { gitService, orvletAgentService } = useServices();
  // Multi-folder projects (specs/multi-folder-projects.md): the panel works on one of the project's
  // folders at a time, the one App.tsx loaded `gitState` for.
  const repositoryFolder = useGitRepositoryFolder({ workspacePath: projectWorkspacePath, workspaceIdentity });
  const workspacePath = repositoryFolder.folder;
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const theme = useOrvletStore((state) => state.theme);
  const codePreviewSettings = useOrvletStore((state) => state.codePreviewSettings);
  const workspaceOpenTarget = useWorkspaceOpenInEditorTarget({
    workspacePath,
    workspaceIdentity,
    workspaceRemoteSessionId,
  });
  const fileActions = useFileContextActions({
    canOpenLocalFileManager: Boolean(isDesktop),
    isRemoteWorkspace:
      Boolean(workspaceRemoteSessionId || workspaceIdentity?.trim()) ||
      workspaceOpenTarget.isRemoteWorkspace,
    remoteTarget: workspaceOpenTarget.remoteTarget,
    workspaceIdentity,
  });
  const resolvedTheme = resolveTheme(theme);
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const reviewTaskKey = getReviewTaskKey({ taskId, workspacePath, workspaceIdentity });
  // "History and tools" opens the Git workbench on this pane's repository folder. The identity travels
  // with the path so a remote workspace stays keyed by its identity (never by a matching path).
  const gitWorkbenchTarget = useMemo(
    () => ({ workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}) }),
    [workspaceIdentity, workspacePath],
  );
  const [viewedMap, setViewedMap] = useState<ReviewViewedMap>(() =>
    readReviewViewedMap(getBrowserStorage(), reviewTaskKey),
  );
  const [hideGenerated, setHideGenerated] = useState(() =>
    readHideGeneratedPreference(getBrowserStorage()),
  );
  const runHunkAction = useGitHunkActionRunner();
  // Only one workflow section is open at a time; the PR section refreshes only while open.
  const [workflowSection, setWorkflowSection] = useState<"worktrees" | "base-sync" | "pull-request" | null>(null);
  const [diffStateByKey, setDiffStateByKey] = useState<Record<string, GitDiffLoadState>>({});
  const diffGenerationRef = useRef(0);
  const pendingDiffKeysRef = useRef(new Set<string>());
  const changeListScrollRef = useRef<HTMLDivElement | null>(null);

  const [keptMap, setKeptMap] = useState<ReviewKeptMap>(() =>
    readReviewKeptMap(getBrowserStorage(), reviewTaskKey),
  );
  const [focusHunk, setFocusHunk] = useState<{ path: string; key: string } | null>(null);
  const lastFocusedRef = useRef<{ path: string; hunkKey: string | null } | null>(null);

  useEffect(() => {
    setViewedMap(readReviewViewedMap(getBrowserStorage(), reviewTaskKey));
    setKeptMap(readReviewKeptMap(getBrowserStorage(), reviewTaskKey));
  }, [reviewTaskKey]);

  // Scopes (specs/review-and-diff.md, "Scopes"): One commit, Branch against a chosen base and Last
  // turn are read-only datasets with their diffs; the other sources come from the Host as before.
  const [commitRef, setCommitRef] = useState("");
  const branchBaseStorageKey = branchBaseKey(workspacePath, workspaceIdentity);
  const [branchBase, setBranchBaseState] = useState(() => readBranchBase(getBrowserStorage(), branchBaseStorageKey));
  const [branchBaseInput, setBranchBaseInput] = useState(branchBase);
  const setBranchBase = useCallback(
    (base: string) => {
      setBranchBaseState(base);
      writeBranchBase(getBrowserStorage(), branchBaseStorageKey, base);
    },
    [branchBaseStorageKey],
  );
  useEffect(() => {
    const stored = readBranchBase(getBrowserStorage(), branchBaseStorageKey);
    setBranchBaseState(stored);
    setBranchBaseInput(stored);
  }, [branchBaseStorageKey]);
  const recentCommits = useRecentCommitRange({
    gitService,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    baseRef: branchBase,
    enabled: selectedSourceId === "commit",
    refreshToken: gitStateInput.revision,
  });
  const branchOptions = useBranchNames({
    gitService,
    workspacePath,
    enabled: selectedSourceId === "branch",
    refreshToken: gitStateInput.revision,
  });
  // A commit opened from a host link stays selected even when it is not among the newest 100.
  const selectedCommitMissing = Boolean(
    commitRef && !recentCommits.commits.some((commit) => commit.sha === commitRef),
  );
  useEffect(() => {
    if (!requestedCommit) return;
    if (requestedCommit.workspaceKey !== (workspaceIdentity?.trim() || projectWorkspacePath)) return;
    if (requestedCommit.remoteSessionId !== workspaceRemoteSessionId) return;
    if (requestedCommit.repositoryPath !== workspacePath) return;
    setCommitRef(requestedCommit.commit);
    onCommitConsumed?.(requestedCommit.requestId);
  }, [requestedCommit, workspaceIdentity, projectWorkspacePath, workspacePath, workspaceRemoteSessionId, onCommitConsumed]);
  const commitScope = useRevisionScope({
    gitService,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    sourceId: "commit",
    target: selectedSourceId === "commit" ? commitRef || recentCommits.commits[0]?.sha || null : null,
    refreshToken: gitStateInput.revision,
  });
  const branchScope = useRevisionScope({
    gitService,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    sourceId: "branch",
    target: selectedSourceId === "branch" && branchBase ? `${branchBase}...HEAD` : null,
    refreshToken: gitStateInput.revision,
  });
  const lastTurnScope = useLastTurnChanges({
    workspacePath: projectWorkspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
    sessionId: taskId ?? null,
    enabled: true,
    folders: repositoryFolder.options,
  });
  const folderCounts = useFolderChangeCounts({
    gitService,
    folders: repositoryFolder.options,
    refreshToken: gitStateInput.revision,
  });
  const gitState = useMemo<GitPaneRepositoryState>(() => {
    const datasets = { ...gitStateInput.datasets };
    if (commitScope.dataset) datasets.commit = commitScope.dataset;
    if (branchScope.dataset) datasets.branch = branchScope.dataset;
    if (lastTurnScope.dataset) datasets["last-turn"] = lastTurnScope.dataset;
    const count = (id: GitChangeSourceId) => datasets[id].sections.reduce((total, section) => total + section.changes.length, 0);
    return {
      ...gitStateInput,
      datasets,
      sourceOptions: gitStateInput.sourceOptions.map((option) => ({
        ...option,
        count: count(option.id),
        ...(option.id === "branch" || option.id === "commit" ? { comparisonLabel: datasets[option.id].comparisonLabel ?? null } : {}),
      })),
    };
  }, [branchScope.dataset, commitScope.dataset, gitStateInput, lastTurnScope.dataset]);
  const scopeState =
    selectedSourceId === "commit" ? commitScope : selectedSourceId === "branch" && branchBase ? branchScope : selectedSourceId === "last-turn" ? lastTurnScope : null;
  const scopeVanished = scopeState?.vanished === true;
  useEffect(() => {
    if (!scopeVanished) return;
    toast("The chosen commit no longer exists. Showing the branch changes.", { variant: "warning" });
    setCommitRef("");
    setBranchBaseInput("");
    setBranchBase("");
    onSelectSource("branch");
  }, [onSelectSource, scopeVanished]);
  const diffsEmbedded = selectedSourceId === "commit" || selectedSourceId === "last-turn" || (selectedSourceId === "branch" && Boolean(branchBase));

  const defaultSourceOption = gitState.sourceOptions[0]!;
  const currentSourceOption =
    gitState.sourceOptions.find((option) => option.id === selectedSourceId) ?? defaultSourceOption;
  const currentDataset = gitState.datasets[currentSourceOption.id] ?? gitState.datasets.unstaged;
  const viewedSync = useReviewViewedSync({ workspacePath, workspaceIdentity, active: currentDataset.id === "branch" });
  const [viewedSyncError, setViewedSyncError] = useState<string | null>(null);
  // A refused write is shown until the source or its pull request changes (row 3185).
  useEffect(() => setViewedSyncError(null), [currentDataset.id, viewedSync.number]);
  const allChanges = useMemo(
    () => currentDataset.sections.flatMap((section) => section.changes),
    [currentDataset],
  );
  // Merge conflicts (specs/merge-conflicts.md): only the Unstaged source lists conflicted files.
  const hasConflicts = currentDataset.id === "unstaged" && allChanges.some((change) => change.isConflicted);
  const conflictState = useGitConflictState({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    enabled: hasConflicts,
    revision: gitState.revision,
  });
  const getLoadedDiff = useCallback(
    (change: GitPaneFileChange): GitDiffResult | null =>
      change.diff ?? diffStateByKey[getDiffCacheKey(currentDataset.id, change.path)]?.diff ?? null,
    [currentDataset.id, diffStateByKey],
  );
  const { currentChanges, hiddenGeneratedCount } = useMemo(() => {
    if (!hideGenerated) {
      return { currentChanges: allChanges, hiddenGeneratedCount: 0 };
    }
    const visible = allChanges.filter(
      (change) =>
        !isGeneratedFilePath(change.repoRelativePath || change.workspaceRelativePath) &&
        !hasGeneratedMarker(getLoadedDiff(change)),
    );
    return { currentChanges: visible, hiddenGeneratedCount: allChanges.length - visible.length };
  }, [allChanges, getLoadedDiff, hideGenerated]);
  const reviewTotals = useMemo(() => {
    if (currentDataset.id !== "branch" && currentDataset.id !== "commit") return null;
    if (currentChanges.length === 0) return null;
    return {
      files: currentChanges.length,
      added: currentChanges.reduce((total, change) => total + change.added, 0),
      removed: currentChanges.reduce((total, change) => total + change.removed, 0),
      base: currentDataset.comparisonBase ?? currentDataset.comparisonLabel ?? null,
    };
  }, [currentChanges, currentDataset]);
  const getViewedState = useCallback(
    (change: GitPaneFileChange) => {
      if (viewedSync.states) return githubViewedToPaneState(viewedSync.states[change.workspaceRelativePath]);
      const diff = getLoadedDiff(change);
      return resolveReviewViewedState({
        entry: viewedMap[getReviewViewedKey(currentDataset.id, change.path)],
        added: change.added,
        removed: change.removed,
        currentFingerprint: diff
          ? getReviewDiffFingerprint({ added: change.added, removed: change.removed, diff })
          : null,
      });
    },
    [currentDataset.id, getLoadedDiff, viewedMap, viewedSync.states],
  );
  const viewedCount = useMemo(
    () =>
      currentChanges.filter((change) => {
        const state = getViewedState(change);
        return state === "viewed" || state === "pending";
      }).length,
    [currentChanges, getViewedState],
  );
  const reviewMode = useReviewModeState(currentChanges);
  const listChanges = reviewMode.listChanges;
  // List/Tree layout for the changes list (specs/change-review.md, row 2218): a pure display
  // model over listChanges; the one-file review mode always uses the flat list.
  const [changeListMode, setChangeListMode] = useState<GitChangeListMode>("list");
  const [collapsedChangeFolders, setCollapsedChangeFolders] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const changeDisplayRows = useMemo(
    () =>
      buildGitChangeRows(listChanges, {
        mode: reviewMode.mode === "one" ? "list" : changeListMode,
        collapsedFolders: collapsedChangeFolders,
      }),
    [changeListMode, collapsedChangeFolders, listChanges, reviewMode.mode],
  );
  // Review changes (specs/change-review.md): the reviewed source is the one the pane shows.
  const reviewSourceId = isChangeReviewSource(currentDataset.id) ? currentDataset.id : "unstaged";
  const changeReview = useChangeReview({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
    taskId: taskId ?? null,
    sourceId: reviewSourceId,
    sourceLabel: describeChangeReviewSource(reviewSourceId, gitState.summary.branchName),
    changes: currentChanges,
    getLoadedDiff,
    onFindingsReady: (paths) => {
      if (paths.length === 0) return;
      setExpandedPaths((current) => new Set([...current, ...paths.slice(0, REVIEW_EXPAND_ALL_LIMIT)]));
    },
  });
  // Simplify changes (specs/simplify-changes.md): same source and files, its own state and key.
  const changeSimplify = useChangeReview({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
    taskId: taskId ?? null,
    sourceId: reviewSourceId,
    sourceLabel: describeChangeReviewSource(reviewSourceId, gitState.summary.branchName),
    changes: currentChanges,
    getLoadedDiff,
    mode: "simplify",
  });
  // Plan-step reviews (specs/plan-step-review.md): the Local Host's reviews of finished plan steps.
  const planStepReviews = usePlanStepReviews({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
  });
  const changeReviewDisabledReason = !isChangeReviewSource(currentDataset.id)
    ? "Choose Unstaged, Staged or Branch to review changes."
    : currentChanges.length === 0
      ? "There are no changes to review."
      : null;
  useChangeReviewOpenRequest(
    workspaceIdentity?.trim() || workspacePath,
    changeReview.start,
    changeReviewDisabledReason === null,
  );
  const normalizedFileChangeFindQuery = fileChangeFindQuery.trim();

  const [initializing, setInitializing] = useState(false);
  const [initializeMessage, setInitializeMessage] = useState<string | null>(null);
  const handleInitializeRepository = useCallback(async () => {
    setInitializing(true);
    setInitializeMessage(null);
    try {
      const result = await gitService.initializeRepository({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      setInitializeMessage(result.message);
      if (result.initialized) onRefresh();
    } catch (error) {
      setInitializeMessage(getErrorMessage(error));
    } finally {
      setInitializing(false);
    }
  }, [gitService, onRefresh, workspaceIdentity, workspacePath]);

  const emptyStateCopy = useMemo(() => {
    if (currentSourceOption.id === "last-turn") {
      return {
        title: intl.formatMessage({ id: "git.empty.lastTurnTitle" }),
        description: intl.formatMessage({
          id: "git.empty.lastTurnDescription",
        }),
      };
    }

    if (gitState.loading) {
      return {
        title: intl.formatMessage({ id: "common.loading" }),
        description: intl.formatMessage({ id: "git.loading.description" }),
      };
    }

    if (gitState.error) {
      return {
        title: intl.formatMessage({ id: "git.error.title" }),
        description: intl.formatMessage(
          { id: "git.error.description" },
          { message: gitState.error },
        ),
      };
    }

    if (!gitState.summary.isGitAvailable) {
      return {
        title: intl.formatMessage({ id: "git.empty.gitUnavailableTitle" }),
        description: intl.formatMessage({
          id: "git.empty.gitUnavailableDescription",
        }),
      };
    }

    if (!gitState.summary.isRepository) {
      return {
        title: intl.formatMessage({ id: "git.empty.notRepositoryTitle" }),
        description: intl.formatMessage({
          id: "git.empty.notRepositoryDescription",
        }),
      };
    }

    return {
      title: intl.formatMessage({ id: "git.empty.title" }),
      description: intl.formatMessage({ id: "git.empty.description" }),
    };
  }, [
    currentSourceOption.id,
    gitState.error,
    gitState.loading,
    gitState.summary.isGitAvailable,
    gitState.summary.isRepository,
    intl,
  ]);

  useEffect(() => {
    diffGenerationRef.current += 1;
    pendingDiffKeysRef.current.clear();
    setDiffStateByKey({});
  }, [gitState.revision, workspaceIdentity, workspacePath]);

  useEffect(() => {
    if (expandedPaths.size === 0) {
      return;
    }

    const present = new Set(currentChanges.map((change) => change.path));
    if ([...expandedPaths].some((path) => !present.has(path))) {
      setExpandedPaths(new Set([...expandedPaths].filter((path) => present.has(path))));
    }
  }, [currentChanges, expandedPaths]);

  // specs/review-and-diff.md "Image diff": the workspace's own Host reads both versions.
  const loadImageDiff = useCallback(
    (change: GitPaneFileChange) =>
      gitService.getImageDiff({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path: change.path, sourceId: currentDataset.id }),
    [currentDataset.id, gitService, workspaceIdentity, workspacePath],
  );

  const loadDiffForChange = useCallback(
    (change: GitPaneFileChange, sourceId: GitChangeSourceId) => {
      if (sourceId === "last-turn" || change.diff || change.isConflicted) {
        return;
      }

      const cacheKey = getDiffCacheKey(sourceId, change.path);
      if (pendingDiffKeysRef.current.has(cacheKey) || diffStateByKey[cacheKey]?.diff) {
        return;
      }

      pendingDiffKeysRef.current.add(cacheKey);
      setDiffStateByKey((current) => ({
        ...current,
        [cacheKey]: {
          loading: true,
          diff: current[cacheKey]?.diff ?? null,
        },
      }));

      const generation = diffGenerationRef.current;
      void gitService
        .getDiff({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          path: change.path,
          sourceId,
        })
        .then((diff) => {
          if (diffGenerationRef.current !== generation) {
            return;
          }

          // For large-document diff lag issues, first verify `whether the card is drawing or the card is rendering`.
          // Every diff start is recorded here, so the fallback conditions can be located quickly from the log.
          // File-change searches preload diffs in bulk; this kind of file-level logging is only suitable for troubleshooting during development.
          // Set this to debug to keep the search behavior from bloating production desktop logs, while retaining the clues needed to locate large diffs that cause jank.
          logger.debug("[GitPane] diff has been charged", {
            workspacePath,
            sourceId,
            path: change.path,
            availability: diff.availability,
            beforeChars: diff.beforeContent?.length ?? 0,
            afterChars: diff.afterContent?.length ?? 0,
          });

          setDiffStateByKey((current) => ({
            ...current,
            [cacheKey]: {
              loading: false,
              diff,
            },
          }));
        })
        .catch((error: unknown) => {
          if (diffGenerationRef.current !== generation) {
            return;
          }

          const message = getErrorMessage(error);
          logger.warn("[GitPane] Read the documents diff failed", {
            workspacePath,
            sourceId,
            path: change.path,
            error: message,
          });
          setDiffStateByKey((current) => ({
            ...current,
            [cacheKey]: {
              loading: false,
              diff: {
                path: change.path,
                availability: "unavailable",
                patch: null,
                beforeContent: null,
                afterContent: null,
                summary: message,
              },
            },
          }));
        })
        .finally(() => {
          pendingDiffKeysRef.current.delete(cacheKey);
        });
    },
    [diffStateByKey, gitService, workspaceIdentity, workspacePath],
  );

  useEffect(() => {
    for (const change of currentChanges) {
      // Expanded files need their diff; files marked viewed need it to verify the mark still matches.
      const marked = Boolean(viewedMap[getReviewViewedKey(currentDataset.id, change.path)]);
      if (expandedPaths.has(change.path) || marked || (currentDataset.readonly && currentChanges.indexOf(change) < 40)) {
        loadDiffForChange(change, currentDataset.id);
      }
    }
  }, [currentChanges, currentDataset.id, currentDataset.readonly, expandedPaths, loadDiffForChange, viewedMap]);

  const fileChangeFindTargets = useMemo(
    () =>
      currentChanges.map((change) => {
        const diffState =
          change.diff ??
          diffStateByKey[getDiffCacheKey(currentDataset.id, change.path)]?.diff ??
          null;
        return {
          path: change.path,
          content: getGitPaneDiffFindContent(diffState),
        };
      }),
    [currentChanges, currentDataset.id, diffStateByKey],
  );
  const fileChangeFindState = useMemo(
    () =>
      getFileChangeFindState(fileChangeFindTargets, fileChangeFindQuery, fileChangeFindActiveIndex),
    [fileChangeFindActiveIndex, fileChangeFindQuery, fileChangeFindTargets],
  );
  const activeFileChangeFindMatch = fileChangeFindState.activeMatch;
  const changeRowVirtualizer = useVirtualizer({
    count: changeDisplayRows.length,
    getItemKey: (index) => {
      const row = changeDisplayRows[index];
      if (!row) return `${currentDataset.id}:${index}`;
      return row.kind === "folder"
        ? `${currentDataset.id}:folder:${row.folderPath}`
        : `${currentDataset.id}:${row.change.path}`;
    },
    getScrollElement: () => changeListScrollRef.current,
    estimateSize: () => GIT_PANE_CHANGE_ROW_ESTIMATE_PX,
    overscan: GIT_PANE_CHANGE_ROW_OVERSCAN,
  });
  const virtualChangeRows = changeRowVirtualizer.getVirtualItems();
  const readingPath =
    reviewMode.mode === "one"
      ? reviewMode.activePath
      : (changeDisplayRows
          .slice(virtualChangeRows[0]?.index ?? 0)
          .find((row) => row.kind === "file")?.change.path ?? null);

  // Scroll the list to a change by path. In tree mode a collapsed ancestor folder hides the
  // file; open its folders first, then scroll once the new rows are in place.
  const changeDisplayRowsRef = useRef(changeDisplayRows);
  changeDisplayRowsRef.current = changeDisplayRows;
  const scrollToChangePath = useCallback(
    (path: string, align: "start" | "center") => {
      const findIndex = () =>
        changeDisplayRowsRef.current.findIndex(
          (row) => row.kind === "file" && row.change.path === path,
        );
      const index = findIndex();
      if (index >= 0) {
        changeRowVirtualizer.scrollToIndex(index, { align });
        return;
      }
      const change = listChanges.find((item) => item.path === path);
      const folder = change ? gitChangeFolderOf(change.workspaceRelativePath) : "";
      if (!folder) return;
      setCollapsedChangeFolders((current) => {
        const next = new Set(current);
        const parts = folder.split("/");
        for (let depth = 1; depth <= parts.length; depth += 1) {
          next.delete(parts.slice(0, depth).join("/"));
        }
        return next;
      });
      requestAnimationFrame(() => {
        const nextIndex = findIndex();
        if (nextIndex >= 0) changeRowVirtualizer.scrollToIndex(nextIndex, { align });
      });
    },
    [changeRowVirtualizer, listChanges],
  );

  useEffect(() => {
    onFileChangeFindMatchCountChange(fileChangeFindState.total);
  }, [fileChangeFindState.total, onFileChangeFindMatchCountChange]);

  useEffect(() => {
    // Review When the panel is open, it will synchronize hundreds of untracked files CDP trace by R click
    // The incident occurred 600ms+ long task. It is only visible; it is opened diff After the change of height,
    // Avoid follow-up virtual lines to continue along the sliding height.
    changeRowVirtualizer.measure();
  }, [changeRowVirtualizer, currentDataset.id, expandedPaths]);

  useEffect(() => {
    if (!normalizedFileChangeFindQuery) {
      return;
    }

    // File changes to find the content in the file that needs to be overlaped.
    // diff It is defaultly unloaded when it starts, so when searching first find the current source diff Repeat and use the same set patch Data calculation is overall.
    for (const change of currentChanges) {
      loadDiffForChange(change, currentDataset.id);
    }
  }, [currentChanges, currentDataset.id, loadDiffForChange, normalizedFileChangeFindQuery]);

  useEffect(() => {
    if (!activeFileChangeFindMatch) {
      return;
    }

    const activeChange = currentChanges.find(
      (change) => change.path === activeFileChangeFindMatch.path,
    );
    if (!activeChange) {
      return;
    }

    if (!expandedPaths.has(activeFileChangeFindMatch.path)) {
      // The active match may be inside a collapsed file: expand it first, then the highlight hook
      // scrolls to the match once the diff is in the DOM.
      setExpandedPaths((current) => new Set(current).add(activeFileChangeFindMatch.path));
    }
    loadDiffForChange(activeChange, currentDataset.id);
  }, [
    activeFileChangeFindMatch,
    currentChanges,
    currentDataset.id,
    expandedPaths,
    fileChangeFindNavigationRequestId,
    loadDiffForChange,
  ]);

  useEffect(() => {
    if (!activeFileChangeFindMatch) {
      return;
    }

    scrollToChangePath(activeFileChangeFindMatch.path, "center");
  }, [
    activeFileChangeFindMatch,
    fileChangeFindNavigationRequestId,
    scrollToChangePath,
  ]);

  const handleSelectSource = (nextSourceId: string) => {
    logger.info(`[GitPane] Change of source workspace=${workspacePath} source=${nextSourceId}`);
    onSelectSource(nextSourceId as GitChangeSourceId);
    setExpandedPaths(new Set());
  };

  const handleExpandChange = (change: GitPaneFileChange, nextOpen: boolean) => {
    logger.info(
      `[GitPane] Exchange of documents workspace=${workspacePath} source=${currentSourceOption.id} path=${change.path} expanded=${nextOpen}`,
    );
    setExpandedPaths((current) => {
      const next = new Set(current);
      if (nextOpen) next.add(change.path);
      else next.delete(change.path);
      return next;
    });
    if (nextOpen) {
      loadDiffForChange(change, currentDataset.id);
    }
  };

  const persistViewedMap = useCallback(
    (update: (current: ReviewViewedMap) => ReviewViewedMap) => {
      setViewedMap((current) => writeReviewViewedMap(getBrowserStorage(), reviewTaskKey, update(current)));
    },
    [reviewTaskKey],
  );

  const handleToggleViewed = useCallback(
    (change: GitPaneFileChange, viewed: boolean) => {
      if (viewedSync.states) {
        // The mark lives on GitHub for a branch with an open pull request (row 3185); a refusal is shown, nothing local is kept.
        setViewedSyncError(null);
        void viewedSync.setViewed(change.workspaceRelativePath, viewed).then((failure) => {
          setViewedSyncError(failure);
          if (!failure && viewed) {
            setExpandedPaths((current) => {
              if (!current.has(change.path)) return current;
              const next = new Set(current);
              next.delete(change.path);
              return next;
            });
          }
        });
        return;
      }
      const key = getReviewViewedKey(currentDataset.id, change.path);
      if (!viewed) {
        persistViewedMap((current) => {
          const next = { ...current };
          delete next[key];
          return next;
        });
        return;
      }
      const markWith = (diff: GitDiffResult | null) =>
        persistViewedMap((current) => ({
          ...current,
          [key]: {
            fingerprint: getReviewDiffFingerprint({ added: change.added, removed: change.removed, diff }),
            markedAt: Date.now(),
          },
        }));
      const loaded = getLoadedDiff(change);
      if (loaded || currentDataset.id === "last-turn") {
        markWith(loaded);
      } else {
        // Mark against the exact diff the Host reports now, so a later change resets the mark.
        void gitService
          .getDiff({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path: change.path, sourceId: currentDataset.id })
          .then(markWith)
          .catch(() => markWith(null));
      }
      // Viewing a file collapses it, as in pull request reviews.
      setExpandedPaths((current) => {
        if (!current.has(change.path)) return current;
        const next = new Set(current);
        next.delete(change.path);
        return next;
      });
    },
    [currentDataset.id, getLoadedDiff, gitService, persistViewedMap, workspaceIdentity, workspacePath, viewedSync],
  );

  const handleHideGeneratedChange = useCallback((hide: boolean) => {
    setHideGenerated(hide);
    writeHideGeneratedPreference(getBrowserStorage(), hide);
  }, []);

  const handleExpandAll = useCallback(() => {
    const paths = currentChanges.slice(0, REVIEW_EXPAND_ALL_LIMIT).map((change) => change.path);
    setExpandedPaths(new Set(paths));
  }, [currentChanges]);

  const handleCollapseAll = useCallback(() => setExpandedPaths(new Set()), []);

  const handleJumpToFile = useCallback(
    (path: string) => {
      const change = currentChanges.find((item) => item.path === path);
      if (!change) return;
      setExpandedPaths((current) => new Set(current).add(path));
      loadDiffForChange(change, currentDataset.id);
      scrollToChangePath(path, "start");
    },
    [currentChanges, currentDataset.id, loadDiffForChange, scrollToChangePath],
  );

  // One file: the file being read is open and loaded; Stacked again scrolls back to it.
  const { mode: reviewModeValue, activePath: reviewActivePath } = reviewMode;
  useEffect(() => {
    if (!reviewActivePath) return;
    if (reviewModeValue === "one") {
      const change = currentChanges.find((entry) => entry.path === reviewActivePath);
      setExpandedPaths((current) => (current.has(reviewActivePath) ? current : new Set(current).add(reviewActivePath)));
      if (change) loadDiffForChange(change, currentDataset.id);
    } else {
      scrollToChangePath(reviewActivePath, "start");
    }
    // Only a change of mode or of the file being read moves anything.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewModeValue, reviewActivePath]);

  // Walk through (specs/change-review.md, "Findings card"): open the file, then bring the finding
  // card at its line into view once the diff has rendered it.
  const handleRevealFinding = useCallback(
    (finding: { id: string; changePath: string }) => {
      handleJumpToFile(finding.changePath);
      let attempts = 0;
      const reveal = () => {
        const card = [...(changeListScrollRef.current?.querySelectorAll<HTMLElement>("[data-finding-id]") ?? [])].find(
          (element) => element.dataset.findingId === finding.id,
        );
        if (card) {
          card.scrollIntoView({ block: "center" });
          card.focus({ preventScroll: true });
          return;
        }
        attempts += 1;
        if (attempts < 20) window.requestAnimationFrame(reveal);
      };
      window.requestAnimationFrame(reveal);
    },
    [handleJumpToFile],
  );

  // Jump from ReviewCommentsPane / ReviewFilesList (specs/diff-review.md): hold the request in
  // state so a concurrent source switch or dataset load can still reveal the file and inline card.
  const [pendingReviewJump, setPendingReviewJump] = useState<{
    request: ReviewDiffJumpRequest;
    expiresAt: number;
  } | null>(null);
  const handleReviewDiffJump = useCallback((request: ReviewDiffJumpRequest) => {
    setPendingReviewJump({ request, expiresAt: Date.now() + 5_000 });
  }, []);
  useReviewDiffJumpRequest(workspaceIdentity?.trim() || projectWorkspacePath, handleReviewDiffJump);
  useEffect(() => {
    if (!pendingReviewJump) return;
    if (Date.now() > pendingReviewJump.expiresAt) {
      setPendingReviewJump(null);
      return;
    }
    const { request } = pendingReviewJump;
    const normalized = normalizeDiffPath(request.path);
    const matched = currentChanges.find(
      (item) =>
        item.path === request.path ||
        normalizeDiffPath(item.workspaceRelativePath) === normalized ||
        normalizeDiffPath(item.repoRelativePath) === normalized ||
        normalizeDiffPath(item.path) === normalized,
    );
    if (!matched) return;
    setPendingReviewJump(null);
    handleJumpToFile(matched.path);
    if (!request.commentId) return;
    const targetId = request.commentId;
    let attempts = 0;
    const reveal = () => {
      const card = [
        ...(changeListScrollRef.current?.querySelectorAll<HTMLElement>("[data-review-comment-id]") ?? []),
      ].find((element) => element.dataset.reviewCommentId === targetId);
      if (card) {
        card.scrollIntoView({ block: "center" });
        card.focus({ preventScroll: true });
        return;
      }
      attempts += 1;
      if (attempts < 20) window.requestAnimationFrame(reveal);
    };
    window.requestAnimationFrame(reveal);
  }, [currentChanges, handleJumpToFile, pendingReviewJump]);

  // Guide rail (specs/review-and-diff.md, "Guide rail"): the manual review's reading order, else the newest
  // plan-step review's. Steps for files outside the pane's current scope are disabled and skipped.
  const planStepEntry = useChangeReviewStore((state) => state.entries[planStepReviews.key] ?? null);
  const guideEntry =
    changeReview.entry?.status === "done" && (changeReview.entry.readingOrder?.length ?? 0) > 0
      ? changeReview.entry
      : planStepEntry?.status === "done" && (planStepEntry.readingOrder?.length ?? 0) > 0
        ? planStepEntry
        : null;
  const guideScope = useMemo(
    () => currentChanges.map((change) => ({ changePath: change.path, path: change.workspaceRelativePath })),
    [currentChanges],
  );
  const handleGuideStep = useCallback(
    (step: GuideRailStep) => {
      if (!step.changePath) return;
      const first = step.findings[0];
      if (first) handleRevealFinding({ id: first.id, changePath: step.changePath });
      else handleJumpToFile(step.changePath);
    },
    [handleJumpToFile, handleRevealFinding],
  );
  const guideRail = useReviewGuideRail({ entry: guideEntry, scope: guideScope, onGoToStep: handleGuideStep });

  const copyText = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast(intl.formatMessage({ id: "git.changeContext.copied" }), { dedupeKey: "git-review-copy" });
      } catch (error) {
        logger.warn("[GitPane] Copy to clipboard failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        toast(intl.formatMessage({ id: "git.changeContext.copyFailed" }), { variant: "warning" });
      }
    },
    [intl],
  );

  const handleCopyGitApplyCommand = useCallback(
    (change: GitPaneFileChange) => {
      const copyFrom = (diff: GitDiffResult | null) => {
        if (!diff?.patch || diff.availability !== "patch") {
          toast(intl.formatMessage({ id: "git.changeContext.noPatch" }), { variant: "warning" });
          return;
        }
        void copyText(buildGitApplyCommand(diff.patch));
      };
      const loaded = getLoadedDiff(change);
      if (loaded || currentDataset.id === "last-turn") {
        copyFrom(loaded);
        return;
      }
      void gitService
        .getDiff({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path: change.path, sourceId: currentDataset.id })
        .then(copyFrom)
        .catch(() => copyFrom(null));
    },
    [copyText, currentDataset.id, getLoadedDiff, gitService, intl, workspaceIdentity, workspacePath],
  );

  const getHunkContext = useCallback(
    (change: GitPaneFileChange): GitHunkActionContext | null => {
      const source =
        currentDataset.id === "staged" && change.section === "staged"
          ? "staged"
          : currentDataset.id === "unstaged" && change.section === "unstaged"
            ? "unstaged"
            : null;
      if (!source) return null;
      return {
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        path: change.path,
        displayName: change.workspaceRelativePath,
        source,
        onChanged: onRefresh,
      };
    },
    [currentDataset.id, onRefresh, workspaceIdentity, workspacePath],
  );

  // Keep triage (specs/review-and-diff.md, "Keep triage").
  const hunkTargets = useMemo(
    () =>
      currentChanges.flatMap((change) => {
        const context = getHunkContext(change);
        return context ? [{ path: change.path, source: context.source }] : [];
      }),
    [currentChanges, getHunkContext],
  );
  // Read-only scopes (One commit, Branch, Last turn): hunks come from the loaded patch; Keep is triage only.
  const isTriageScope = currentDataset.readonly;
  const patchTargets = useMemo(
    () =>
      isTriageScope
        ? currentChanges.flatMap((change) => {
            const patch = getLoadedDiff(change)?.patch;
            return patch ? [{ path: change.path, patch }] : [];
          })
        : [],
    [currentChanges, getLoadedDiff, isTriageScope],
  );
  const hunkKeysByPath = useReviewHunkKeys({
    patchTargets,
    gitService,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    targets: hunkTargets,
    revision: gitState.revision,
  });
  const persistKeptMap = useCallback(
    (update: (current: ReviewKeptMap) => ReviewKeptMap) => {
      setKeptMap((current) => {
        const next = update(current);
        return next === current ? current : writeReviewKeptMap(getBrowserStorage(), reviewTaskKey, next);
      });
    },
    [reviewTaskKey],
  );
  // A hunk the agent edited again has a new key, so its old kept key is dropped when the diff is re-read.
  useEffect(() => {
    persistKeptMap((current) => {
      let next = current;
      for (const [path, keys] of Object.entries(hunkKeysByPath)) {
        next = pruneKeptKeys(next, getReviewKeptKey(currentDataset.id, path), keys);
      }
      return next;
    });
  }, [currentDataset.id, hunkKeysByPath, persistKeptMap]);
  const progressFiles = useMemo(
    () =>
      (isTriageScope ? currentChanges.map((item) => ({ path: item.path })) : hunkTargets).flatMap((target) => {
        const change = currentChanges.find((item) => item.path === target.path);
        if (!change) return [];
        const state = getViewedState(change);
        return [
          {
            fileKey: getReviewKeptKey(currentDataset.id, change.path),
            path: change.path,
            hunkKeys: hunkKeysByPath[change.path] ?? null,
            viewed: state === "viewed" || state === "pending",
          },
        ];
      }),
    [currentChanges, currentDataset.id, getViewedState, hunkKeysByPath, hunkTargets, isTriageScope],
  );
  const hunkProgress = useMemo(() => computeReviewProgress(progressFiles, keptMap), [keptMap, progressFiles]);
  const handleToggleKept = useCallback(
    (change: GitPaneFileChange, hunkKey: string, fileHunkKeys: readonly string[]) => {
      const state = getViewedState(change);
      const decision = decideKeepToggle({
        map: keptMap,
        fileKey: getReviewKeptKey(currentDataset.id, change.path),
        hunkKey,
        fileHunkKeys,
        fileViewed: state === "viewed" || state === "pending",
        now: Date.now(),
      });
      lastFocusedRef.current = { path: change.path, hunkKey };
      persistKeptMap(() => decision.kept);
      if (decision.viewed !== null) handleToggleViewed(change, decision.viewed);
    },
    [currentDataset.id, getViewedState, handleToggleViewed, keptMap, persistKeptMap],
  );
  const handleNextUnreviewed = useCallback(() => {
    const last = lastFocusedRef.current;
    const next = findNextUnreviewed(
      progressFiles,
      keptMap,
      last ? { fileKey: getReviewKeptKey(currentDataset.id, last.path), hunkKey: last.hunkKey } : null,
    );
    if (!next) {
      toast(intl.formatMessage({ id: "git.review.allReviewed" }), { dedupeKey: "git-review-all-reviewed" });
      return;
    }
    handleJumpToFile(next.path);
    lastFocusedRef.current = { path: next.path, hunkKey: next.hunkKey };
    if (next.hunkKey) setFocusHunk({ path: next.path, key: next.hunkKey });
  }, [currentDataset.id, handleJumpToFile, intl, keptMap, progressFiles]);
  const handleAskAboutHunk = useCallback(
    async (change: GitPaneFileChange, hunk: GitDiffHunk, question: string) => {
      if (!taskId) return false;
      const sent = await sendSteerTextToTask({
        agentService: orvletAgentService,
        scope: {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
        },
        taskId,
        text: buildHunkAskMessage({ path: change.workspaceRelativePath, hunk, question }),
        label: "hunk-question",
      });
      toast(intl.formatMessage({ id: sent ? "git.hunk.askSent" : "git.hunk.askFailed" }), sent ? undefined : { variant: "warning" });
      return sent;
    },
    [intl, orvletAgentService, taskId, workspaceIdentity, workspacePath, workspaceRemoteSessionId],
  );
  // Read-only scopes carry no Host hunk operations; the context only names the file.
  const triageHunkContext = useCallback(
    (change: GitPaneFileChange): GitHunkActionContext => ({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      path: change.path,
      displayName: change.workspaceRelativePath,
      source: "unstaged",
      onChanged: onRefresh,
    }),
    [onRefresh, workspaceIdentity, workspacePath],
  );
  // After V, refocus the file row once the re-render has actually dropped the focused element (focus on body
  // or on a node that left the document), so the collapse timing cannot race the refocus.
  const refocusPathRef = useRef<string | null>(null);
  useEffect(() => {
    const path = refocusPathRef.current;
    if (!path) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) {
      // Focus is on a live element. Keep waiting only while it is the soon-to-be-removed hunk of that file.
      if (!(active instanceof HTMLElement && active.dataset.hunkPath === path)) refocusPathRef.current = null;
      return;
    }
    const header = [...document.querySelectorAll<HTMLElement>("[data-git-pane-change-path]")].find(
      (element) => element.dataset.gitPaneChangePath === path,
    );
    const button = header?.querySelector<HTMLElement>("button[aria-expanded]");
    if (button) {
      button.focus({ preventScroll: true });
      refocusPathRef.current = null;
    }
  }, [expandedPaths, viewedMap, currentChanges, diffStateByKey]);
  const handleHunkFocused = useCallback(() => setFocusHunk(null), []);
  const handleReviewKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      const guideKey = guideRail.model
        ? getGuideRailKey({
            key: event.key,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            defaultPrevented: event.defaultPrevented,
            target: event.target,
          })
        : null;
      if (guideKey) {
        event.preventDefault();
        if (guideKey === "next") guideRail.next();
        else guideRail.back();
        return;
      }
      const shortcut = getReviewPaneShortcut({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        defaultPrevented: event.defaultPrevented,
        target: event.target,
      });
      if (!shortcut) return;
      if (shortcut === "nextUnreviewed") {
        event.preventDefault();
        handleNextUnreviewed();
        return;
      }
      const row = (event.target as HTMLElement).closest<HTMLElement>("[data-git-pane-change-virtual-row]");
      const index = row ? Number(row.dataset.index) : Number.NaN;
      const displayRow = Number.isInteger(index) ? changeDisplayRows[index] : undefined;
      const path =
        displayRow?.kind === "file" ? displayRow.change.path : lastFocusedRef.current?.path;
      const change = currentChanges.find((item) => item.path === path);
      if (!change) return;
      event.preventDefault();
      lastFocusedRef.current = { path: change.path, hunkKey: lastFocusedRef.current?.path === change.path ? lastFocusedRef.current.hunkKey : null };
      const state = getViewedState(change);
      handleToggleViewed(change, !(state === "viewed" || state === "pending"));
      // Viewing collapses the file and removes the focused hunk; the effect below puts focus on the file row.
      refocusPathRef.current = change.path;
    },
    [changeDisplayRows, currentChanges, getViewedState, guideRail, handleNextUnreviewed, handleToggleViewed],
  );

  const runFileMutation = useCallback(
    (label: string, mutation: () => Promise<void>) => {
      void mutation()
        .catch((error: unknown) => {
          toast(
            intl.formatMessage(
              { id: "git.hunk.toast.failed" },
              { file: label, message: error instanceof Error ? error.message : String(error) },
            ),
            { variant: "warning" },
          );
        })
        .finally(onRefresh);
    },
    [intl, onRefresh],
  );

  const getFileActions = useCallback(
    (change: GitPaneFileChange): GitPaneChangeReviewProps["fileActions"] => {
      if (currentDataset.id === "staged" && change.section === "staged") {
        return {
          unstage: () =>
            runFileMutation(change.workspaceRelativePath, () =>
              gitService.unstagePaths({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), paths: [change.path] }),
            ),
        };
      }
      if (currentDataset.id !== "unstaged") {
        return {};
      }
      const actions: GitPaneChangeReviewProps["fileActions"] = {};
      if (change.section === "unstaged" || change.section === "untracked") {
        actions.stage = () =>
          runFileMutation(change.workspaceRelativePath, () =>
            gitService.stagePaths({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), paths: [change.path] }),
          );
      }
      const context = getHunkContext(change);
      if (context) {
        // Reverting a whole file goes through the hunk path so it is confirmed and can be undone.
        actions.revertAll = () => {
          void gitService
            .getDiffHunks({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path: change.path, source: "unstaged" })
            .then((result) => {
              if (result.status !== "ok" || !result.file || result.file.hunks.length === 0) {
                toast(
                  intl.formatMessage(
                    { id: "git.hunk.toast.failed" },
                    {
                      file: change.workspaceRelativePath,
                      message: result.status === "ok" ? "no text hunks" : result.message,
                    },
                  ),
                  { variant: "warning" },
                );
                return;
              }
              const hunks = result.file.hunks;
              const count = hunks.reduce(
                (total, hunk) => total + hunk.lines.filter((line) => line.kind !== "context").length,
                0,
              );
              return runHunkAction(context, "revert", hunks.map((hunk) => toHunkSelection(hunk)), count);
            });
        };
      }
      return actions;
    },
    [currentDataset.id, getHunkContext, gitService, intl, runFileMutation, runHunkAction, workspaceIdentity, workspacePath],
  );

  const resolveChangePath = useCallback(
    (change: GitPaneFileChange) =>
      isAbsoluteFilePath(change.path) ? change.path : joinFilePath(workspacePath, change.path),
    [workspacePath],
  );

  // Native edges (specs/native-desktop-edges.md): drag a changed file out of the app, and the
  // diff line menu's Open in Editor and Comment… (a steer to the open task).
  const isRemoteReviewWorkspace =
    Boolean(workspaceRemoteSessionId || workspaceIdentity?.trim()) ||
    workspaceOpenTarget.isRemoteWorkspace;
  const handleStartFileDrag = useMemo(() => {
    const startFileDrag = platform?.startFileDrag;
    if (!isDesktop || isRemoteReviewWorkspace || !startFileDrag) return undefined;
    return (change: GitPaneFileChange) => startFileDrag(resolveChangePath(change));
  }, [isDesktop, isRemoteReviewWorkspace, platform, resolveChangePath]);
  const handleOpenChangeInEditor = useCallback(
    async (change: GitPaneFileChange) => {
      if (!platform) return;
      try {
        const remoteTarget = workspaceOpenTarget.remoteTarget;
        const installedEditors = await platform.getInstalledEditors();
        const { selectedEditor } = resolveWorkspaceEditorSelection({
          installedEditors: isRemoteReviewWorkspace && !remoteTarget ? [] : installedEditors,
          selectedEditorId: readLastSelectedEditorId(),
          remoteTarget,
        });
        if (!selectedEditor) {
          toast(intl.formatMessage({ id: "nativeEdges.diff.noEditor" }), { variant: "warning" });
          return;
        }
        const result = await platform.openInEditor(selectedEditor.id, resolveChangePath(change), {
          pathKind: "file",
          ...(remoteTarget ? { remoteTarget } : {}),
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        });
        if (!result.success) {
          logger.warn("[GitPane] opening the file in the editor failed", { error: result.error });
          toast(intl.formatMessage({ id: "nativeEdges.diff.openInEditorFailed" }), {
            variant: "warning",
          });
        }
      } catch (error) {
        logger.warn("[GitPane] opening the file in the editor failed", { error: String(error) });
        toast(intl.formatMessage({ id: "nativeEdges.diff.openInEditorFailed" }), { variant: "warning" });
      }
    },
    [intl, isRemoteReviewWorkspace, platform, resolveChangePath, workspaceIdentity, workspaceOpenTarget.remoteTarget],
  );
  const handleCommentOnDiff = useCallback(
    (change: GitPaneFileChange, comment: DiffLineComment) =>
      taskId
        ? sendDiffCommentToTask({
            agentService: orvletAgentService,
            scope: {
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
            },
            taskId,
            path: change.workspaceRelativePath,
            comment,
          })
        : Promise.resolve(false),
    [orvletAgentService, taskId, workspaceIdentity, workspacePath, workspaceRemoteSessionId],
  );
  const handleAskAgentToResolve = useCallback(async () => {
    if (!taskId || !conflictState) return false;
    const sent = await sendSteerTextToTask({
      agentService: orvletAgentService,
      scope: {
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
      },
      taskId,
      text: buildConflictResolutionMessage({
        operation: conflictState.operation,
        files: conflictState.files.map((file) => file.workspaceRelativePath),
      }),
      label: "conflict-resolution",
    });
    toast(sent ? "Asked the agent to resolve the conflicts." : "The task did not accept the request.", sent ? undefined : { variant: "warning" });
    return sent;
  }, [conflictState, orvletAgentService, taskId, workspaceIdentity, workspacePath, workspaceRemoteSessionId]);
  const changeReviewActions = useMemo(
    () => ({ canFix: changeReview.canFix, onFix: changeReview.fix, onDismiss: changeReview.dismiss }),
    [changeReview.canFix, changeReview.dismiss, changeReview.fix],
  );
  // Save for later: a review comment kept with the task (specs/review-feedback.md).
  const reviewComments = useReviewComments({
    taskId,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
  });
  const reviewCommentsByPath = useMemo(
    () => groupReviewCommentsByNormalizedPath(reviewComments.comments),
    [reviewComments.comments],
  );
  const savedCommentActions = useMemo<DiffSavedCommentActions>(
    () => ({
      onToggleStatus: (comment: ReviewComment) =>
        reviewComments.update(comment.id, { status: comment.status === "resolved" ? "open" : "resolved" }),
      onRemove: (commentId: string) => reviewComments.remove(commentId),
      onQueueToNextTurn: async (commentId: string) => {
        const count = await reviewComments.send("unsent", { commentIds: [commentId] });
        if (count > 0) toast("Sent 1 comment to its review chat");
        return count;
      },
    }),
    [reviewComments],
  );
  const openReviewComments = useOpenReviewComments();
  const handleSaveDiffComment = useCallback(
    async (change: GitPaneFileChange, comment: DiffLineComment) => {
      const saved = await reviewComments.add(
        {
          kind: "diff",
          path: change.workspaceRelativePath,
          startLine: Math.min(comment.range.start, comment.range.end),
          endLine: Math.max(comment.range.start, comment.range.end),
          side: comment.range.side === "deletions" ? "deletions" : "additions",
          code: clampReviewQuote(comment.code),
        },
        comment.comment,
      );
      if (saved) toastCommentSaved(openReviewComments && taskId ? () => openReviewComments(taskId) : null);
      return Boolean(saved);
    },
    [openReviewComments, reviewComments, taskId],
  );
  const handleOpenChangeInTab = useCallback(
    (change: GitPaneFileChange, line: number) => {
      const path = resolveChangePath(change);
      onOpenCodeViewer?.(
        buildDiffLineTabSource({
          path,
          relativePath: change.workspaceRelativePath,
          line,
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
        }),
      );
    },
    [onOpenCodeViewer, resolveChangePath, workspaceIdentity, workspacePath, workspaceRemoteSessionId],
  );
  const diffLineMenu = useMemo<GitPaneDiffLineMenu>(
    () => ({
      ...(platform ? { onOpenInEditor: (change) => void handleOpenChangeInEditor(change) } : {}),
      ...(onOpenFileTab ? { onOpenAsTab: (change) => onOpenFileTab(resolveChangePath(change)) } : {}),
      ...(onOpenCodeViewer ? { onOpenInTab: handleOpenChangeInTab } : {}),
      ...(taskId ? { onComment: handleCommentOnDiff } : {}),
      ...(taskId && reviewComments.available ? { onSaveComment: handleSaveDiffComment } : {}),
    }),
    [handleCommentOnDiff, handleOpenChangeInEditor, handleOpenChangeInTab, handleSaveDiffComment, onOpenCodeViewer, onOpenFileTab, platform, resolveChangePath, reviewComments.available, taskId],
  );

  const handleCopyAbsolutePath = useCallback(
    (change: GitPaneFileChange) => {
      void fileActions.copyAbsolutePath({ path: resolveChangePath(change) });
    },
    [fileActions, resolveChangePath],
  );
  const handleCopyProjectRelativePath = useCallback(
    (change: GitPaneFileChange) => {
      void fileActions.copyRelativePath({
        path: resolveChangePath(change),
        relativePath:
          change.workspaceRelativePath ||
          getWorkspaceFileRelativePath(workspacePath, resolveChangePath(change)),
      });
    },
    [fileActions, resolveChangePath, workspacePath],
  );
  const handleCopyRepoRelativePath = useCallback(
    (change: GitPaneFileChange) => {
      void fileActions.copyRelativePath({
        path: resolveChangePath(change),
        relativePath: change.repoRelativePath || change.workspaceRelativePath,
      });
    },
    [fileActions, resolveChangePath],
  );

  const handleRevealChangeInFileManager = useCallback(
    (change: GitPaneFileChange) => {
      void fileActions.revealInFileManager({
        path: resolveChangePath(change),
        deleted: change.kind === "deleted",
        kind: "file",
      });
    },
    [fileActions, resolveChangePath],
  );

  const handleRevealChangeInFileTree = useCallback(
    (change: GitPaneFileChange) => {
      onRevealFileInTree?.(resolveChangePath(change));
    },
    [onRevealFileInTree, resolveChangePath],
  );

  const contextMenuLabels = useMemo(
    () => ({
      copyAbsolutePath: intl.formatMessage({ id: "fileActions.copyAbsolutePath" }),
      copyRepoRelativePath: intl.formatMessage({ id: "git.changeContext.copyRepoRelativePath" }),
      copyProjectRelativePath: intl.formatMessage({
        id: "git.changeContext.copyProjectRelativePath",
      }),
      copyGitApplyCommand: intl.formatMessage({ id: "git.changeContext.copyGitApplyCommand" }),
      revealInFileManager: intl.formatMessage({ id: "git.changeContext.revealInFileManager" }),
      revealInFileTree: intl.formatMessage({ id: "git.changeContext.revealInFileTree" }),
      stageFile: intl.formatMessage({ id: "git.file.stage" }),
      unstageFile: intl.formatMessage({ id: "git.file.unstage" }),
      revertFile: intl.formatMessage({ id: "git.file.revert" }),
      viewed: intl.formatMessage({ id: "git.review.viewed" }),
      markViewed: intl.formatMessage({ id: "git.review.markViewed" }),
      changedSinceViewed: intl.formatMessage({ id: "git.review.changedSinceViewed" }),
    }),
    [intl],
  );

  return (
    <section
      data-testid={TID_GIT_PANE}
      className="flex h-full min-h-0 flex-col bg-background"
      onKeyDown={(event) => {
        reviewMode.onKeyDown(event);
        handleReviewKeyDown(event);
      }}
    >
      {repositoryFolder.options.length > 1 ? (
        <div className="flex min-w-0 items-center gap-2 px-3 pt-3" data-testid="git-pane-repository-folder">
          <span className="shrink-0 text-ui-sm text-foreground-subtle">Folder</span>
          <Select
            value={workspacePath}
            onValueChange={(folder) => selectGitRepositoryFolder(repositoryFolder.projectKey, folder)}
          >
            <SelectTrigger className="min-w-0 max-w-full" size="lg" aria-label="Project folder shown in the Git panel">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              {repositoryFolder.options.map((folder, index) => (
                <SelectItem key={folder} value={folder}>
                  <span className="font-mono">{folder.split("/").filter(Boolean).pop() ?? folder}</span>
                  <span className="ml-2 text-foreground-subtle">{index === 0 ? "main folder" : folder}</span>
                  {folderCounts.get(folder) ? (
                    <span className="ml-2 font-mono text-ui-sm" data-testid="git-pane-folder-counts">
                      <span className="text-success">+{folderCounts.get(folder)!.added}</span>{" "}
                      <span className="text-destructive">−{folderCounts.get(folder)!.removed}</span>
                    </span>
                  ) : null}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      {taskFolder ? <GitPaneTaskFolderSection {...taskFolder} /> : (
        <GitPaneTaskFolderPanel
          workspacePath={projectWorkspacePath}
          workspaceIdentity={workspaceIdentity}
          workspaceRemoteSessionId={workspaceRemoteSessionId}
          {...(onOpenFileTab ? { onOpenFile: onOpenFileTab } : {})}
        />
      )}
      {gitState.summary.isRepository || gitState.loading ? (
        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <Select value={currentSourceOption.id} onValueChange={handleSelectSource}>
            <SelectTrigger
              className="h-7 max-w-full text-ui-sm"
              size="default"
              aria-label={intl.formatMessage({ id: "a11y.gitPane.source" })}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              {gitState.sourceOptions.map((option) => (
                <SelectItem key={option.id} value={option.id} disabled={option.disabled}>
                  {intl.formatMessage({ id: getSourceMessageId(option.id) })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-ui-xs"
              disabled={gitState.loading}
              onClick={onRefresh}
            >
              <RefreshCw className={cn("size-3.5", gitState.loading && "animate-spin")} />
              {intl.formatMessage({ id: "git.action.refresh" })}
            </Button>
          </div>
        </div>
      ) : null}

      {currentSourceOption.id === "commit" ? (
        <div className="flex flex-col gap-1 px-3 pb-2" data-testid="git-scope-commit">
          <Select value={commitRef || recentCommits.commits[0]?.sha || ""} onValueChange={setCommitRef}>
            <SelectTrigger className="max-w-full" size="lg" aria-label="Commit">
              <SelectValue placeholder="No commits" />
            </SelectTrigger>
            <SelectContent align="start">
              {selectedCommitMissing ? (
                <SelectItem value={commitRef}>
                  <span className="font-mono">{commitRef.slice(0, 7)}</span>
                  <span className="ml-2">Opened from a link</span>
                </SelectItem>
              ) : null}
              {recentCommits.commits.map((commit) => (
                <SelectItem key={commit.sha} value={commit.sha}>
                  <span className="font-mono">{commit.sha.slice(0, 7)}</span>
                  <span className="ml-2">{commit.subject}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {recentCommits.error ? <p role="alert" className="text-ui-sm text-destructive">{recentCommits.error}</p> : null}
          {recentCommits.historyFallback ? <p className="text-ui-sm text-foreground-subtlest" data-testid="git-scope-history-fallback">No commits in the branch comparison. Showing recent HEAD history.</p> : null}
          {recentCommits.truncated ? (
            <p className="text-ui-sm text-foreground-subtlest" data-testid="git-scope-commit-truncated">
              {intl.formatMessage(
                { id: "git.review.commitTruncated" },
                { count: recentCommits.commits.length },
              )}
            </p>
          ) : null}
        </div>
      ) : null}
      {currentSourceOption.id === "branch" ? (
        <form
          className="flex items-center gap-1.5 px-3 pb-2"
          data-testid="git-scope-branch-base"
          onSubmit={(event) => {
            event.preventDefault();
            setBranchBase(branchBaseInput.trim());
          }}
        >
          <Input
            aria-label="Compare with"
            list="git-scope-branch-bases"
            value={branchBaseInput}
            placeholder={currentDataset.comparisonLabel ? `Default: ${currentDataset.comparisonLabel}` : "Default base"}
            onChange={(event) => setBranchBaseInput(event.target.value)}
            onBlur={() => setBranchBase(branchBaseInput.trim())}
          />
          <datalist id="git-scope-branch-bases">
            {branchOptions.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          {branchBase ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setBranchBaseInput("");
                setBranchBase("");
              }}
            >
              Default base
            </Button>
          ) : null}
        </form>
      ) : null}
      {scopeState?.notice ? (
        <p className="px-3 pb-2 text-ui-sm text-foreground-subtle" data-testid="git-scope-notice">
          {scopeState.notice}
        </p>
      ) : null}
      {scopeState?.status === "error" ? (
        <p className="px-3 pb-2 text-ui-sm text-destructive" data-testid="git-scope-error">
          {scopeState.error}
        </p>
      ) : scopeState?.status === "loading" ? (
        <p className="px-3 pb-2 text-ui-sm text-foreground-subtle" data-testid="git-scope-loading">
          Loading…
        </p>
      ) : currentDataset.comparisonLabel && diffsEmbedded ? (
        <p className="truncate px-3 pb-2 text-ui-sm text-foreground-subtle" data-testid="git-scope-label">
          {currentDataset.comparisonLabel}
        </p>
      ) : null}

      <LinearStatusCommentCard workspacePath={workspacePath} {...(workspaceIdentity ? { workspaceIdentity } : {})}
        {...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {})} taskId={taskId ?? null} />
      {gitState.summary.isRepository ? (
        <div className="flex flex-col gap-2 px-3 pb-2" data-testid="git-pane-workflow">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["worktrees", "Worktrees", FolderGit2Icon],
                ["base-sync", "Update from base", GitMergeIcon],
                ["pull-request", "Pull request", GitPullRequestIcon],
              ] as const
            ).map(([id, label, Icon]) => (
              <Button
                key={id}
                type="button"
                size="sm"
                variant="outline"
                aria-expanded={workflowSection === id}
                data-testid={`git-pane-section-${id}`}
                onClick={() => setWorkflowSection((current) => (current === id ? null : id))}
              >
                <ChevronRightIcon
                  className={cn("transition-transform", workflowSection === id && "rotate-90")}
                />
                <Icon />
                {label}
              </Button>
            ))}
            <GitBatchButton workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} remoteSessionId={workspaceRemoteSessionId} additionalFolders={repositoryFolder.options} onChanged={onRefresh} />
            <IssueTaskButton workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} remoteSessionId={workspaceRemoteSessionId} />
          </div>
          {workflowSection === "worktrees" ? (
            <div className="max-h-[45vh] overflow-auto">
              <GitPaneWorktrees
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
                defaultBaseRef={gitState.summary.branchName}
                onRepositoryChanged={onRefresh}
              />
              <div className="mt-3 border-t border-border pt-2">
                <GitPaneWorkspaceProviders workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
              </div>
            </div>
          ) : null}
          {workflowSection === "base-sync" ? (
            <div className="max-h-[45vh] overflow-auto">
              <GitPaneBaseSync
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
                onRepositoryChanged={onRefresh}
                onShowConflicts={() => {
                  setWorkflowSection(null);
                  handleSelectSource("unstaged");
                }}
              />
            </div>
          ) : null}
          {workflowSection === "pull-request" ? (
            <div className="max-h-[45vh] overflow-auto">
              <ForgeAwarePullRequest
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
                branchName={gitState.summary.branchName}
                fallback={
                  <GitPanePullRequest
                    workspacePath={workspacePath}
                    workspaceIdentity={workspaceIdentity}
                    taskId={taskId ?? null}
                    savedReviewComments={reviewComments.comments}
                    onRepositoryChanged={onRefresh}
                    branchSync={{
                      branchName: gitState.summary.branchName,
                      ahead: gitState.summary.ahead,
                      behind: gitState.summary.behind,
                      published: gitState.summary.trackingBranchName !== null,
                    }}
                  />
                }
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {conflictState ? (
        <GitPaneConflictBanner
          state={conflictState}
          canAskAgent={Boolean(taskId)}
          onAskAgent={handleAskAgentToResolve}
        />
      ) : null}

      {allChanges.length > 0 ? (
        <GitPaneReviewToolbar
          files={currentChanges.map((change) => {
            const state = getViewedState(change);
            return {
              path: change.path,
              displayPath: change.workspaceRelativePath,
              viewed: state === "viewed" || state === "pending",
            };
          })}
          viewedCount={viewedCount}
          totals={reviewTotals}
          hunkProgress={hunkProgress.total > 0 ? hunkProgress : null}
          onNextUnreviewed={handleNextUnreviewed}
          anyExpanded={expandedPaths.size > 0}
          hideGenerated={hideGenerated}
          hiddenGeneratedCount={hiddenGeneratedCount}
          onExpandAll={handleExpandAll}
          onCollapseAll={handleCollapseAll}
          onHideGeneratedChange={handleHideGeneratedChange}
          onJumpToFile={handleJumpToFile}
          readingPath={readingPath}
          viewedSyncNote={currentDataset.id === "branch" ? viewedSyncNote(viewedSync.mode, viewedSync.number, viewedSyncError ?? viewedSync.error) : null}
          gitWorkbenchTarget={gitWorkbenchTarget}
        />
      ) : null}

      {allChanges.length > 1 ? (
        <GitPaneReviewModeBar
          mode={reviewMode.mode}
          onModeChange={reviewMode.setMode}
          position={reviewMode.position}
          total={currentChanges.length}
          onStep={reviewMode.step}
          showManyFilesHint={reviewMode.showManyFilesHint}
          onDismissHint={reviewMode.dismissHint}
        />
      ) : null}

      {allChanges.length > 1 && reviewMode.mode !== "one" ? (
        <div className="flex items-center gap-1 px-2 py-1" data-testid="git-changes-view-toggle">
          <button
            type="button"
            aria-pressed={changeListMode === "list"}
            data-testid="git-changes-view-list"
            className={cn(
              "flex items-center gap-1 rounded px-1.5 py-0.5 text-ui-sm",
              changeListMode === "list" ? "bg-selected text-foreground" : "text-foreground-subtle hover:bg-hover",
            )}
            onClick={() => setChangeListMode("list")}
          >
            <ListIcon className="size-3.5" />
            {intl.formatMessage({ id: "git.changesView.list" })}
          </button>
          <button
            type="button"
            aria-pressed={changeListMode === "tree"}
            data-testid="git-changes-view-tree"
            className={cn(
              "flex items-center gap-1 rounded px-1.5 py-0.5 text-ui-sm",
              changeListMode === "tree" ? "bg-selected text-foreground" : "text-foreground-subtle hover:bg-hover",
            )}
            onClick={() => setChangeListMode("tree")}
          >
            <ListTreeIcon className="size-3.5" />
            {intl.formatMessage({ id: "git.changesView.tree" })}
          </button>
        </div>
      ) : null}

      {gitState.summary.isRepository ? (
        // The review cards scroll inside a capped region so the guide rail, findings and plan-step cards never
        // squeeze the file list to nothing in a short pane.
        <div className="max-h-[40%] shrink-0 overflow-auto" data-testid="git-pane-review-cards">
          <GitPaneChangeReviewBar review={changeReview} disabledReason={changeReviewDisabledReason} />
          <ReviewGuideRail rail={guideRail} summary={guideEntry?.summary ?? null} />
          <ChangeReviewFindingsCard review={changeReview} onReveal={handleRevealFinding} />
          <GitPaneSimplifyPanel simplify={changeSimplify} disabledReason={changeReviewDisabledReason} />
          <PlanRailPane
            steps={planStepReviews.latest.map((record) => ({
              id: record.id,
              title: record.step,
              status:
                record.status === "reviewing"
                  ? "in_progress"
                  : record.status === "approved"
                    ? "completed"
                    : "pending",
            }))}
          />
          <PlanStepReviewCard storeKey={planStepReviews.key} records={planStepReviews.latest} history={planStepReviews.all} />
        </div>
      ) : null}

      <div className="min-h-0 flex-1">
        {listChanges.length > 0 ? (
          <div ref={changeListScrollRef} className="h-full min-h-0 w-full overflow-auto">
            <div
              className="relative w-full min-w-0"
              style={{ height: `${changeRowVirtualizer.getTotalSize()}px` }}
            >
              {virtualChangeRows.map((virtualRow) => {
                const displayRow = changeDisplayRows[virtualRow.index];
                if (!displayRow) {
                  return null;
                }
                if (displayRow.kind === "folder") {
                  const { folderPath, name, depth, fileCount, added, removed, collapsed } = displayRow;
                  return (
                    <div
                      key={virtualRow.key}
                      ref={changeRowVirtualizer.measureElement}
                      className="absolute left-0 w-full min-w-0"
                      data-git-pane-change-folder-row
                      data-index={virtualRow.index}
                      style={{ top: `${virtualRow.start}px` }}
                    >
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        data-testid="git-change-folder"
                        className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-ui-sm text-foreground-subtle hover:bg-hover"
                        style={{ paddingLeft: `${8 + depth * 14}px` }}
                        onClick={() =>
                          setCollapsedChangeFolders((current) => {
                            const next = new Set(current);
                            if (next.has(folderPath)) next.delete(folderPath);
                            else next.add(folderPath);
                            return next;
                          })
                        }
                      >
                        {collapsed ? (
                          <ChevronRightIcon className="size-3.5 shrink-0" />
                        ) : (
                          <ChevronDownIcon className="size-3.5 shrink-0" />
                        )}
                        <span className="min-w-0 truncate font-medium text-foreground">{name}</span>
                        <span className="shrink-0">
                          {intl.formatMessage({ id: "git.changesView.folderFiles" }, { count: String(fileCount) })}
                        </span>
                        {collapsed ? (
                          <span className="shrink-0">
                            <span className="text-diff-added">+{added}</span>
                            <span className="ml-2 text-diff-removed">-{removed}</span>
                          </span>
                        ) : null}
                      </button>
                    </div>
                  );
                }
                const change = displayRow.change;

                const isExpanded = expandedPaths.has(change.path);
                const diffCacheKey = getDiffCacheKey(currentDataset.id, change.path);
                const cachedDiffState = diffStateByKey[diffCacheKey];
                const diffState = change.diff ?? cachedDiffState?.diff ?? null;
                const isDiffLoading =
                  isExpanded && !change.diff && (!cachedDiffState || cachedDiffState.loading);
                const fileSavedComments =
                  reviewCommentsByPath.get(normalizeDiffPath(change.workspaceRelativePath)) ??
                  reviewCommentsByPath.get(normalizeDiffPath(change.repoRelativePath)) ??
                  reviewCommentsByPath.get(normalizeDiffPath(change.path));

                return (
                  <div
                    key={virtualRow.key}
                    ref={changeRowVirtualizer.measureElement}
                    className="absolute left-0 w-full min-w-0"
                    data-git-pane-change-virtual-row
                    data-index={virtualRow.index}
                    // transform Locations will be placed within sticky The name fails, it is opened diff The title is no longer on top.
                    // Changed top Keep the virtual rolling layout, while sticky Continue to refer to the rolling container.
                    style={{
                      top: `${virtualRow.start}px`,
                      paddingLeft: displayRow.depth > 0 ? `${displayRow.depth * 14}px` : undefined,
                    }}
                  >
                    <GitPaneChangeCard
                      change={change}
                      conflictView={
                        isExpanded && change.isConflicted && currentDataset.id === "unstaged" ? (
                          <GitPaneConflictView
                            workspacePath={workspacePath}
                            {...(workspaceIdentity ? { workspaceIdentity } : {})}
                            path={change.path}
                            displayName={change.workspaceRelativePath}
                            revision={gitState.revision}
                            codeFontSizePx={codePreviewSettings.fontSizePx}
                            onChanged={onRefresh}
                          />
                        ) : undefined
                      }
                      reviewFindings={
                        changeReview.entry?.status === "done"
                          ? {
                              findings: changeReview.findingsForChange(change, diffState),
                              actions: changeReviewActions,
                            }
                          : undefined
                      }
                      savedComments={fileSavedComments}
                      savedCommentActions={fileSavedComments ? savedCommentActions : undefined}
                      diffLineMenu={diffLineMenu}
                      onStartFileDrag={change.kind === "deleted" ? undefined : handleStartFileDrag}
                      review={{
                        viewedState: getViewedState(change),
                        onToggleViewed: handleToggleViewed,
                        hunkContext: isExpanded ? (getHunkContext(change) ?? (isTriageScope ? triageHunkContext(change) : null)) : null,
                        hunkExtras:
                          getHunkContext(change) || isTriageScope
                            ? {
                                keep: {
                                  keptKeys: new Set(keptMap[getReviewKeptKey(currentDataset.id, change.path)]?.keys ?? []),
                                  onToggle: (hunkKey, fileHunkKeys) => handleToggleKept(change, hunkKey, fileHunkKeys),
                                  focusHunkKey: focusHunk?.path === change.path ? focusHunk.key : null,
                                  onFocused: handleHunkFocused,
                                },
                                ask: { ...(taskId ? { send: (hunk, question) => handleAskAboutHunk(change, hunk, question) } : {}) },
                                ...(isTriageScope ? { readOnlyPatch: getLoadedDiff(change)?.patch ?? null } : {}),
                              }
                            : undefined,
                        revision: gitState.revision,
                        fileActions: getFileActions(change),
                        onCopyRepoRelativePath: handleCopyRepoRelativePath,
                        onCopyProjectRelativePath: handleCopyProjectRelativePath,
                        onCopyGitApplyCommand: handleCopyGitApplyCommand,
                      }}
                      contextMenuLabels={contextMenuLabels}
                      diffState={diffState}
                      isDiffLoading={isDiffLoading}
                      isExpanded={isExpanded}
                      canRevealInFileManager={fileActions.canRevealInFileManager({
                        path: resolveChangePath(change),
                        deleted: change.kind === "deleted",
                      })}
                      codePreviewSettings={codePreviewSettings}
                      resolvedTheme={resolvedTheme}
                      onCopyAbsolutePath={handleCopyAbsolutePath}
                      onOpenChange={handleExpandChange}
                      onRevealInFileManager={handleRevealChangeInFileManager}
                      onRevealInFileTree={
                        onRevealFileInTree ? handleRevealChangeInFileTree : undefined
                      }
                      loadImageDiff={diffsEmbedded ? undefined : loadImageDiff}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col items-start justify-start overflow-auto px-6 pt-8" data-testid="git-pane-empty">
            {gitState.loading && currentSourceOption.id !== "last-turn" ? (
              <SkeletonLines widths={[62, 88, 74]} label={emptyStateCopy.title} className="w-full max-w-sm" />
            ) : (
              <Empty
                icon={<FileTextIcon />}
                title={emptyStateCopy.title}
                description={emptyStateCopy.description}
                className="max-w-lg items-start px-0 py-0 text-left"
                action={
                  gitState.summary.isGitAvailable && !gitState.summary.isRepository && !gitState.loading && !gitState.error ? (
                    <div className="flex flex-col items-start gap-2">
                      <Button type="button" size="lg" variant="default" disabled={initializing} onClick={() => void handleInitializeRepository()} data-testid="git-initialize-repository">
                        {intl.formatMessage({ id: "git.initializeRepository.button" })}
                      </Button>
                      {initializeMessage ? <p className="text-ui-sm text-foreground-subtle" role="status">{initializeMessage}</p> : null}
                    </div>
                  ) : undefined
                }
              />
            )}
            {gitState.summary.isGitAvailable && !gitState.summary.isRepository && !gitState.loading && !gitState.error ? (
              <div className="mt-6 w-full max-w-lg border-t border-border/60 pt-5 pb-4 text-left">
                <GitPaneWorkspaceProviders workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}
