// History workbench routes of IGitService: graph filters and divergence, interactive rebase, hunk
// picking, cherry-pick preview, the undo journal, submodules and Git LFS. Each runs on the Host that
// owns the workspace (specs/visual-interactive-rebase.md, specs/git-undo-journal.md,
// specs/git-graph-filter.md, specs/git-conflict-preview.md, specs/git-submodule-lifecycle.md,
// specs/git-lfs-management.md).
import type {
  GitBranchDivergence,
  GitBranchDivergenceRequest,
  GitCherryPickPreviewRequest,
  GitCherryPickPreviewResult,
  GitCherryPickRequest,
  GitCherryPickResult,
  GitCommitGraphFilter,
  GitCommitHunksRequest,
  GitCommitHunksResult,
  GitDeleteUndoBackupRequest,
  GitGraphRefsRequest,
  GitGraphRefsResult,
  GitLfsActionRequest,
  GitLfsActionResult,
  GitLfsLocks,
  GitLfsOverview,
  GitLfsOverviewRequest,
  GitOperationControlRequest,
  GitOperationControlResult,
  GitPickCommitHunksRequest,
  GitPickCommitHunksResult,
  GitRebasePlanRequest,
  GitRebaseStartRequest,
  GitRebaseState,
  GitRebaseStateRequest,
  GitSubmoduleActionRequest,
  GitSubmoduleList,
  GitSubmoduleListRequest,
  GitSubmoduleReview,
  GitSubmoduleReviewRequest,
  GitUndoJournal,
  GitUndoJournalRequest,
  GitUndoToCommitRequest,
  GitUndoToCommitResult,
  GitBranchStackControlRequest,
  GitBranchStackOperation,
  GitBranchStackPullRequestsRequest,
  GitBranchStackPullRequestsResult,
  GitBranchStackRestackPlan,
  GitBranchStackRestackRequest,
  GitBranchStackSetParentRequest,
  GitBranchStackStartRestackRequest,
  GitBranchStackState,
  GitBranchStackStateRequest,
  RebasePlan,
  CommitSplitApplyRequest,
  CommitSplitApplyResult,
  CommitSplitPlan,
  CommitSplitPlanRequest,
} from "@orvlet/shared";
import { createGitLocalRepository } from "./gitLocalRepository.js";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";
import type { GitCliRepo } from "./repo/gitCliTypes.js";
import { buildCommitGraphFilterArgs, createHistoryQueryService } from "./historyQueryService.js";
import { createInteractiveRebaseService } from "./visualInteractiveRebaseService.js";
import { createCommitHunkPickService } from "./commitHunkPick.js";
import { createCherryPickPreviewService } from "./cherryPickPreviewService.js";
import { createUndoJournalService } from "./undoJournalService.js";
import { createGitSubmoduleService } from "./gitSubmoduleService.js";
import { createGitLfsService } from "./gitLfsService.js";
import { createGitBranchStackService } from "./branchStackService.js";
import {
  createGitBranchStackPullRequestPublisher,
  type BranchStackPullRequestForge,
} from "./branchStackPullRequests.js";
import { createGitBranchStackStore, type GitBranchStackStore } from "./branchStackStore.js";
import type { GitWorktreeService } from "./worktreeService.js";
import { createCommitSplitService, type CommitSplitModel } from "./commitSplitService.js";
import type { CheckSandboxProvider } from "./verifyCommand.js";

export interface IGitHistoryWorkbench {
  /** Branches, remote-tracking branches and tags for the graph's branch solo chooser. */
  getGraphRefs(params: GitGraphRefsRequest): Promise<GitGraphRefsResult>;
  /** Commits ahead of and behind the upstream; nothing is fetched. */
  getBranchDivergence(params: GitBranchDivergenceRequest): Promise<GitBranchDivergence>;
  planInteractiveRebase(params: GitRebasePlanRequest): Promise<RebasePlan>;
  /** Runs `git rebase -i` for a confirmed plan after saving a backup ref. Never pushes. */
  startInteractiveRebase(params: GitRebaseStartRequest): Promise<GitRebaseState>;
  getInteractiveRebaseState(params: GitRebaseStateRequest): Promise<GitRebaseState>;
  /** `git rebase|cherry-pick --continue|--skip|--abort`, confirmed by the user. */
  controlGitOperation(params: GitOperationControlRequest): Promise<GitOperationControlResult>;
  getCommitHunks(params: GitCommitHunksRequest): Promise<GitCommitHunksResult>;
  /** Applies selected hunks of a commit and commits them as one new commit. */
  pickCommitHunks(params: GitPickCommitHunksRequest): Promise<GitPickCommitHunksResult>;
  /** In-memory cherry-pick dry run; the checkout is untouched. */
  previewCherryPick(params: GitCherryPickPreviewRequest): Promise<GitCherryPickPreviewResult>;
  cherryPickCommits(params: GitCherryPickRequest): Promise<GitCherryPickResult>;
  getUndoJournal(params: GitUndoJournalRequest): Promise<GitUndoJournal>;
  /** Moves the branch back with `git reset --keep` after saving a backup ref. */
  undoToCommit(params: GitUndoToCommitRequest): Promise<GitUndoToCommitResult>;
  deleteUndoBackup(params: GitDeleteUndoBackupRequest): Promise<{ deleted: string }>;
  listSubmodules(params: GitSubmoduleListRequest): Promise<GitSubmoduleList>;
  runSubmoduleAction(params: GitSubmoduleActionRequest): Promise<GitSubmoduleList>;
  reviewSubmodulePointer(params: GitSubmoduleReviewRequest): Promise<GitSubmoduleReview>;
  getLfsOverview(params: GitLfsOverviewRequest): Promise<GitLfsOverview>;
  listLfsLocks(params: GitLfsOverviewRequest): Promise<GitLfsLocks>;
  runLfsAction(params: GitLfsActionRequest): Promise<GitLfsActionResult>;
  /** The model proposes ordered commits for the working tree (specs/commit-splitting.md). */
  planCommitSplit(params: CommitSplitPlanRequest): Promise<CommitSplitPlan>;
  /** Creates the confirmed commits, optionally checking each one; moves the branch only on success. */
  applyCommitSplit(params: CommitSplitApplyRequest): Promise<CommitSplitApplyResult>;
  getBranchStackState(params: GitBranchStackStateRequest): Promise<GitBranchStackState>;
  setBranchStackParent(params: GitBranchStackSetParentRequest): Promise<GitBranchStackState>;
  previewBranchStackRestack(
    params: GitBranchStackRestackRequest,
  ): Promise<GitBranchStackRestackPlan>;
  startBranchStackRestack(
    params: GitBranchStackStartRestackRequest,
  ): Promise<GitBranchStackOperation>;
  controlBranchStackRestack(params: GitBranchStackControlRequest): Promise<GitBranchStackOperation>;
  /** Opens one pull request per branch below the root, each with `base = parent` (specs/git-branch-stacks.md). */
  openBranchStackPullRequests(
    params: GitBranchStackPullRequestsRequest,
  ): Promise<GitBranchStackPullRequestsResult>;
}

export function createGitHistoryWorkbench(options: {
  repo: GitCliRepo;
  commandProvider?: GitCommandProvider;
  /** The Host's current model, for commit splitting. */
  model?: CommitSplitModel;
  /** The command sandbox for split checks (defaults to the project's). */
  sandbox?: CheckSandboxProvider;
  worktrees: GitWorktreeService;
  branchStackStore?: GitBranchStackStore;
  /** Pull requests of a stack; absent on a Host without a forge route. */
  github?: BranchStackPullRequestForge;
}) {
  const resolve = createGitLocalRepository({
    repo: options.repo,
    ...(options.commandProvider ? { commandProvider: options.commandProvider } : {}),
    operationName: "history",
    refreshLabel: "the view",
  });
  const commandOptions = options.commandProvider
    ? { commandProvider: options.commandProvider }
    : {};
  const history = createHistoryQueryService({ resolve });
  const rebase = createInteractiveRebaseService({ resolve });
  const hunks = createCommitHunkPickService({ resolve });
  const cherryPick = createCherryPickPreviewService({ resolve });
  const undo = createUndoJournalService({ resolve });
  const submodules = createGitSubmoduleService({ resolve, ...commandOptions });
  const lfs = createGitLfsService({ resolve, ...commandOptions });
  const split = createCommitSplitService({
    resolve,
    ...(options.model ? { model: options.model } : {}),
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
  });
  const branchStacks = createGitBranchStackService({
    resolve,
    store: options.branchStackStore ?? createGitBranchStackStore(),
    worktrees: options.worktrees,
  });
  const stackPullRequests = options.github
    ? createGitBranchStackPullRequestPublisher({
        resolve,
        getState: branchStacks.getBranchStackState,
        forge: options.github,
      })
    : null;
  const methods: IGitHistoryWorkbench = {
    getGraphRefs: history.getGraphRefs,
    getBranchDivergence: history.getBranchDivergence,
    planInteractiveRebase: rebase.planInteractiveRebase,
    startInteractiveRebase: rebase.startInteractiveRebase,
    getInteractiveRebaseState: rebase.getInteractiveRebaseState,
    controlGitOperation: rebase.controlGitOperation,
    getCommitHunks: hunks.getCommitHunks,
    pickCommitHunks: hunks.pickCommitHunks,
    previewCherryPick: cherryPick.previewCherryPick,
    cherryPickCommits: cherryPick.cherryPickCommits,
    getUndoJournal: undo.getUndoJournal,
    undoToCommit: undo.undoToCommit,
    deleteUndoBackup: undo.deleteUndoBackup,
    listSubmodules: submodules.listSubmodules,
    runSubmoduleAction: submodules.runSubmoduleAction,
    reviewSubmodulePointer: submodules.reviewSubmodulePointer,
    getLfsOverview: lfs.getLfsOverview,
    listLfsLocks: lfs.listLfsLocks,
    runLfsAction: lfs.runLfsAction,
    planCommitSplit: split.planCommitSplit,
    applyCommitSplit: split.applyCommitSplit,
    getBranchStackState: branchStacks.getBranchStackState,
    setBranchStackParent: branchStacks.setBranchStackParent,
    previewBranchStackRestack: branchStacks.previewBranchStackRestack,
    startBranchStackRestack: branchStacks.startBranchStackRestack,
    controlBranchStackRestack: branchStacks.controlBranchStackRestack,
    openBranchStackPullRequests: async (params) => {
      if (!stackPullRequests) throw new Error("Pull requests are not available on this Host.");
      return await stackPullRequests.openBranchStackPullRequests(params);
    },
  };
  return {
    methods,
    /** Validated `git log` arguments for a graph filter. */
    async graphFilterArgs(workspacePath: string, filter: GitCommitGraphFilter) {
      return await buildCommitGraphFilterArgs(await resolve(workspacePath), filter);
    },
  };
}
