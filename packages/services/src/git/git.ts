import type { ForgeReferenceRequest, ForgeReferenceSuggestion } from "@orvlet/shared";
import type { GitWorktreeReadiness, GitWorktreeReadinessRequest, GitWorktreeRetrySetupRequest, GitWorktreeRepairRequest } from "@orvlet/shared";
import type { GitWorktreeParkingCaptureRequest, GitWorktreeParkingCaptureSummary, GitWorktreeParkingListRequest, GitWorktreeParkingListResult, GitWorktreeParkingRecoveryRequest, GitWorktreeParkingRecoveryResult } from "@orvlet/shared";
import type { IGitBatchService } from "./gitBatch.js";
import type {
  GitConflictPreviewListRequest,
  GitConflictPreviewTargets,
  GitConflictPreviewRequest,
  GitConflictPreviewResult,
  GitStashRequest,
  GitStashResult,
  GitStashPreviewRequest,
  GitStashPreview,
  GitStashMutationRequest,
  GitStashMutationResult,
  GitConflictFile,
  GitConflictFileRequest,
  GitConflictMarkResolvedRequest,
  GitConflictMutationResult,
  GitConflictResolveHunksRequest,
  GitConflictSaveRequest,
  GitConflictState,
  GitConflictStateRequest,
  GitAbortBaseSyncResult,
  GitDefaultBranchPullRequest,
  GitDefaultBranchPullResult,
  GitBaseSyncState,
  GitSyncWithBaseRequest,
  GitSyncWithBaseResult,
  GitApplyHunksRequest,
  GitApplyHunksResult,
  GitBlameRequest,
  GitBlameResult,
  GitDiffHunksRequest,
  GitDiffHunksResult,
  GitUndoHunkRevertRequest,
  GitUndoHunkRevertResult,
  GitBranchMutationResult,
  GitBranchComparison,
  GitCommitGraphRequest,
  GitCommitGraphResult,
  GitReflogRequest,
  GitReflogResult,
  GitReflogRecoveryRequest,
  GitReflogRecoveryResult,
  GitCreateBranchRequest,
  GitChangesRequest,
  GitCommitRequest,
  GitCommitResult,
  GitDiffQuery,
  GitDiffResult,
  GitDiscardPathsRequest,
  GitGenerateCommitMessageRequest,
  GitGenerateCommitMessageResult,
  GitGeneratePullRequestDescriptionRequest,
  GitGeneratePullRequestDescriptionResult,
  GitInstructionsRequest,
  GitInstructionsView,
  GitWorktreeCleanupListRequest,
  GitWorktreeCleanupListResult,
  GitWorktreeCleanupRequest,
  GitWorktreeCleanupResult,
  GitIdentity,
  GitIgnoredPathsRequest,
  GitLocalBranchListResult,
  GitPathMutationRequest,
  GitPushRequest,
  GitPushResult,
  GitRefreshRequest,
  GitRefreshResult,
  GitRepositoryRequest,
  GitRepositorySummary,
  GitWorkspaceRepositoryInfo,
  GitRepositoryTrustDecisionRequest,
  GitRepositoryTrustRequest,
  GitRepositoryTrustView,
  GitFileChange,
  GitSwitchBranchRequest,
  GitHubCheck,
  GitHubFixChecksDraft,
  GitHubCreatePullRequestRequest,
  GitHubPullRequest,
  GitHubPullRequestDetails,
  GitHubPullRequestNumberRequest,
  GitHubListPullRequestsRequest,
  GitHubPullRequestReviewInboxRequest,
  GitHubPullRequestReviewInboxItem,
  GitHubPullRequestReviewFilesRequest,
  GitRemoteOrigin,
  GitHubSetPullRequestFileViewedRequest,
  GitHubPullRequestReviewFile,
  AutoCommitState,
  AutoCommitUpdateRequest,
  AutoCommitWorkspaceRequest,
  GitHubRequest,
  GitHubResult,
  GitHubReviewComment,
  GitHubSaveTokenRequest,
  GitHubSubmitPullRequestReviewRequest,
  GitHubPullRequestReviewDiffRequest,
  GitHubPullRequestReviewDiff,
  GitHubSubmittedReview,
  GitHubStatus,
  GitHubTokenRequest,
  GitHubCheckoutPullRequestRequest,
  GitHubPullRequestCheckout,
  ForgeAcknowledgement,
  ForgeCapability,
  ForgeCheck,
  ForgeCreateRequest,
  ForgeEditRequest,
  ForgeHostRequest,
  ForgeHostSettingsPatch,
  ForgeHostStatus,
  ForgeKind,
  ForgeLineCommentRequest,
  ForgeListRequest,
  ForgeMergeRequest,
  ForgePullRequest,
  ForgePullRequestRef,
  ForgeRepoRequest,
  ForgeRepositoryInfo,
  ForgeResult,
  ForgeReviewRequest,
  ForgeReviewersRequest,
  ForgeSaveTokenRequest,
  GitLabMergeRequest,
  GitLabMergeRequestByUrlRequest,
  GitLabMergeRequestCheckout,
  GitLabMergeRequestRequest,
  GitLabMergeRequestResult,
  GitWorktreeAbortApplyResult,
  GitWorktreeApplyRequest,
  GitWorktreeApplyResult,
  GitWorktreeCreateRequest,
  GitWorktreeCreateResult,
  GitWorktreeIncludeResult,
  GitWorktreeListRequest,
  GitWorktreeListResult,
  GitWorktreePruneResult,
  GitWorktreeRemoveOrphanRequest,
  GitWorktreeRemoveRequest,
  GitWorktreeRemoveResult,
} from "@orvlet/shared";
import {
  ServiceChannels,
  type RevisionReviewDiff,
  type RevisionReviewRequest,
} from "@orvlet/shared";
import type {
  CloneRepositoryRequest,
  CloneRepositoryStart,
  CloneStatus,
  GitImageDiffResult,
  RepositorySearchRequest,
  RepositorySearchResult,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { IGitIssueService } from "./gitIssues.js";
import type { IGitHistoryWorkbench } from "./gitHistoryWorkbench.js";
import type { IGitTagService } from "./tagService.js";
import type { IGitForgeLifecycleService } from "./forge/forgeLifecycleContract.js";

export interface IGitService
  extends IGitHistoryWorkbench,
    IGitIssueService,
    IGitBatchService,
    IGitTagService,
    IGitForgeLifecycleService {
  getRepositorySummary(params: GitRepositoryRequest): Promise<GitRepositorySummary>;
  getWorkspaceRepositoryInfo(params: GitRepositoryRequest): Promise<GitWorkspaceRepositoryInfo>;
  getLocalBranches(params: GitRepositoryRequest): Promise<GitLocalBranchListResult>;
  /** Remote branches grouped by remote, from local refs only (specs/branch-picker-remotes.md). */
  getRemoteBranches(params: GitRepositoryRequest): Promise<import("@orvlet/shared").GitRemoteBranchListResult>;
  /** The user's explicit fetch of every remote; a failure is reported and the cached refs stay. */
  fetchRemoteBranches(params: GitRepositoryRequest): Promise<import("@orvlet/shared").GitFetchRemotesResult>;
  /**
   * The configured remotes of the repository as `host/owner/repo` keys (no credentials, ports or raw
   * addresses). A folder that is not a repository, or a remote that is not a network address, gives none.
   */
  getRemoteOrigins(params: GitRepositoryRequest): Promise<{ origins: GitRemoteOrigin[] }>;
  getCommitGraph(params: GitCommitGraphRequest): Promise<GitCommitGraphResult>;
  getReflog(params: GitReflogRequest): Promise<GitReflogResult>;
  /** Create an explicit new branch without changing the checkout (specs/git-reflog.md). */
  recoverReflogCommit(params: GitReflogRecoveryRequest): Promise<GitReflogRecoveryResult>;
  /** Git-owned stash snapshots and confirmed mutations (specs/git-stashes.md). */
  getStashes(params: GitStashRequest): Promise<GitStashResult>;
  getConflictPreviewTargets(
    params: GitConflictPreviewListRequest,
  ): Promise<GitConflictPreviewTargets>;
  previewBranchConflicts(params: GitConflictPreviewRequest): Promise<GitConflictPreviewResult>;
  getStashPreview(params: GitStashPreviewRequest): Promise<GitStashPreview>;
  mutateStash(params: GitStashMutationRequest): Promise<GitStashMutationResult>;
  switchBranch(params: GitSwitchBranchRequest): Promise<GitBranchMutationResult>;
  createBranchAndSwitch(params: GitCreateBranchRequest): Promise<GitBranchMutationResult>;
  getChanges(params: GitChangesRequest): Promise<GitFileChange[]>;
  getIgnoredPaths(params: GitIgnoredPathsRequest): Promise<string[]>;
  getDiff(params: GitDiffQuery): Promise<GitDiffResult>;
  getBranchComparison(params: GitRepositoryRequest): Promise<GitBranchComparison>;
  /** `/review [branch|commit|range]` (specs/multi-agent-commands.md): resolved target and per-file patches. */
  getRevisionReviewDiff(params: RevisionReviewRequest): Promise<RevisionReviewDiff>;
  /** The newest 100 commits of the branch comparison, for the One commit picker (specs/review-and-diff.md). */
  getReviewBranchCommits(params: import("@orvlet/shared").ReviewBranchCommitsRequest): Promise<import("@orvlet/shared").ReviewBranchCommitsResult>;
  /** Whether a host commit link exists in this repository on any branch; reads the commit only. */
  resolveReviewCommit(params: import("@orvlet/shared").ReviewCommitRequest): Promise<import("@orvlet/shared").ReviewCommitResult>;
  stagePaths(params: GitPathMutationRequest): Promise<void>;
  unstagePaths(params: GitPathMutationRequest): Promise<void>;
  discardPaths(params: GitDiscardPathsRequest): Promise<void>;
  generateCommitMessage(
    params: GitGenerateCommitMessageRequest,
  ): Promise<GitGenerateCommitMessageResult>;
  /** Title and description drafted from the branch's commits and diff; never posted (specs/commit-and-pr-instructions.md). */
  /** Prefilled compare URL when `gh` is missing or signed out (specs/commit-and-pr-instructions.md). */
  getPullRequestCompareUrl(
    params: import("@orvlet/shared").GitPullRequestCompareUrlRequest,
  ): Promise<import("@orvlet/shared").GitPullRequestCompareUrlResult>;
  generatePullRequestDescription(
    params: GitGeneratePullRequestDescriptionRequest,
  ): Promise<GitGeneratePullRequestDescriptionResult>;
  /** The commit and pull request instructions that apply to a workspace, with project file status. */
  getGitInstructions(params: GitInstructionsRequest): Promise<GitInstructionsView>;
  /** What a user Git action here would run, and the stored decision (specs/git-hardening.md). */
  getRepositoryTrust(params: GitRepositoryTrustRequest): Promise<GitRepositoryTrustView>;
  /** Saves the user's decision for the digest they reviewed; a stale digest is refused. */
  setRepositoryTrust(params: GitRepositoryTrustDecisionRequest): Promise<GitRepositoryTrustView>;
  commit(params: GitCommitRequest): Promise<GitCommitResult>;
  push(params: GitPushRequest): Promise<GitPushResult>;
  getIdentity(params: GitRepositoryRequest): Promise<GitIdentity>;
  refresh(params: GitRefreshRequest): Promise<GitRefreshResult>;

  // Review pane hunk operations and blame (specs/review-and-diff.md). The Host recomputes every patch.
  getDiffHunks(params: GitDiffHunksRequest): Promise<GitDiffHunksResult>;
  applyHunks(params: GitApplyHunksRequest): Promise<GitApplyHunksResult>;
  undoHunkRevert(params: GitUndoHunkRevertRequest): Promise<GitUndoHunkRevertResult>;
  getBlame(params: GitBlameRequest): Promise<GitBlameResult>;

  // Merge conflicts (specs/merge-conflicts.md). The Host re-reads and fingerprints every file; none
  // of these commits, continues or aborts the operation.
  getConflictState(params: GitConflictStateRequest): Promise<GitConflictState>;
  getConflictFile(params: GitConflictFileRequest): Promise<GitConflictFile>;
  resolveConflictHunks(params: GitConflictResolveHunksRequest): Promise<GitConflictMutationResult>;
  saveConflictFile(params: GitConflictSaveRequest): Promise<GitConflictMutationResult>;
  /** `git add` of one conflicted file, only with the user's confirmation. */
  markConflictResolved(params: GitConflictMarkResolvedRequest): Promise<GitConflictMutationResult>;

  // Worktree tasks (specs/worktrees.md). The owning Host runs every operation.
  parkWorktreeCheckout(params: GitWorktreeParkingCaptureRequest): Promise<GitWorktreeParkingCaptureSummary>;
  restoreParkedWorktree(params: GitWorktreeParkingRecoveryRequest): Promise<GitWorktreeParkingRecoveryResult>;
  prepareWorktreeParking(params: GitWorktreeParkingCaptureRequest): Promise<GitWorktreeParkingCaptureSummary>;
  listWorktreeParkingCaptures(params: GitWorktreeParkingListRequest): Promise<GitWorktreeParkingListResult>;
  recoverWorktreeParking(params: GitWorktreeParkingRecoveryRequest): Promise<GitWorktreeParkingRecoveryResult>;
  listWorktrees(params: GitWorktreeListRequest): Promise<GitWorktreeListResult>;
  /** Archived worktree cleanup bookkeeping: a task worktree was opened, archived or unarchived (specs/worktrees.md). */
  noteWorktreeUse(params: import("@orvlet/shared").GitWorktreeUseRequest): Promise<{ recorded: boolean }>;
  /** The saved snapshot of a cleaned-up task worktree at this path, or null (read-only). */
  getParkedWorktree(params: { workspacePath: string; workspaceIdentity?: string }): Promise<import("@orvlet/shared").GitWorktreeParkedCheckout | null>;
  createWorktree(params: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult>;
  getWorktreeReadiness(params: GitWorktreeReadinessRequest): Promise<GitWorktreeReadiness | null>;
  retryWorktreeSetup(params: GitWorktreeRetrySetupRequest): Promise<GitWorktreeReadiness>;
  repairWorktreeCheckout(params: GitWorktreeRepairRequest): Promise<GitWorktreeReadiness>;
  removeWorktree(params: GitWorktreeRemoveRequest): Promise<GitWorktreeRemoveResult>;
  applyWorktree(params: GitWorktreeApplyRequest): Promise<GitWorktreeApplyResult>;
  abortWorktreeApply(params: GitRepositoryRequest): Promise<GitWorktreeAbortApplyResult>;
  /** Runs `git init` plus an empty initial commit in a folder that is not inside a repository (specs/non-git-projects.md). */
  initializeRepository(params: import("@orvlet/shared").GitInitializeRepositoryRequest): Promise<import("@orvlet/shared").GitInitializeRepositoryResult>;
  pruneWorktrees(params: GitRepositoryRequest): Promise<GitWorktreePruneResult>;
  /** Workspace providers (row 3080, specs/worktrees.md): isolated folders made by a declared command pair. */
  createProviderWorkspace(params: import("@orvlet/shared").WorkspaceProviderCreateRequest): Promise<import("@orvlet/shared").WorkspaceProviderCreateResult>;
  listProviderWorkspaces(params: import("@orvlet/shared").WorkspaceProviderListRequest): Promise<import("@orvlet/shared").WorkspaceProviderEntry[]>;
  removeProviderWorkspace(params: import("@orvlet/shared").WorkspaceProviderRemoveRequest): Promise<import("@orvlet/shared").WorkspaceProviderRemoveResult>;
  removeOrphanedWorktree(
    params: GitWorktreeRemoveOrphanRequest,
  ): Promise<{ removed: boolean; message: string }>;
  readWorktreeInclude(params: GitRepositoryRequest): Promise<GitWorktreeIncludeResult>;
  /** Opt-in cleanup (specs/worktrees.md, "Cleaning up old worktrees"): read-only candidate list. */
  listWorktreeCleanupCandidates(
    params: GitWorktreeCleanupListRequest,
  ): Promise<GitWorktreeCleanupListResult>;
  /** Removes only the confirmed paths that are still candidates; branches are kept. */
  cleanupWorktrees(params: GitWorktreeCleanupRequest): Promise<GitWorktreeCleanupResult>;
  /** The managed worktree a thread runs in, for the "also remove its worktree" choice when the thread is deleted (row 3053). */
  getThreadWorktree(params: { workspacePath: string; workspaceIdentity?: string; taskId: string }): Promise<import("@orvlet/shared").GitThreadWorktree | null>;
  /** Creates a named project in Orvlet's data folder with a README, an icon and a first commit (row 3038). */
  createProjectFromNothing(params: import("@orvlet/shared").GitCreateProjectRequest): Promise<import("@orvlet/shared").GitCreateProjectResult>;
  /** Creates a private hosted repository for a local repository, adds it as origin and pushes (row 3038). */
  publishRepository(params: import("@orvlet/shared").GitPublishRepositoryRequest): Promise<import("@orvlet/shared").GitPublishRepositoryResult>;
  /** The persisted review guide of a pull request, with the stops whose lines changed since (row 3047). */
  getReviewGuide(params: import("@orvlet/shared").ReviewGuideRequest): Promise<import("@orvlet/shared").ReviewGuideView>;
  /** Active or failed review-guide run for a pull request, if any (specs/agent-pr-ci-mcp-tools.md). */
  getReviewGuideRun(params: import("@orvlet/shared").ReviewGuideRequest): Promise<import("@orvlet/shared").ReviewGuideRunState | null>;
  /** Writes (or, with `rewrite`, rewrites) the guide in a temporary checkout; nothing is posted (row 3047). */
  generateReviewGuide(params: import("@orvlet/shared").ReviewGuideGenerateRequest): Promise<import("@orvlet/shared").ReviewGuideView>;
  /** Starts guides for several pull requests one after another (row 3047). */
  startReviewGuides(params: import("@orvlet/shared").ReviewGuideBatchRequest): Promise<import("@orvlet/shared").ReviewGuideBatchOutcome[]>;
  /** Starts up to 20 review-guide runs asynchronously with same-head in-flight join (specs/agent-pr-ci-mcp-tools.md). */
  startReviewGuideRuns(params: import("@orvlet/shared").ReviewGuideBatchRequest): Promise<import("@orvlet/shared").ReviewGuideRunStartOutcome[]>;
  getReviewGuideInstructions(params: { workspacePath: string; workspaceIdentity?: string }): Promise<string>;
  /** Runs the automatic worktree cleanup policy now; `dryRun` removes nothing and reports what would go (row 3053). */
  runWorktreeCleanupPolicy(params: { dryRun?: boolean }): Promise<import("@orvlet/shared").WorktreeCleanupRunReport>;
  /** The last runs of the automatic worktree cleanup, newest first (row 3053). */
  getWorktreeCleanupReports(): Promise<import("@orvlet/shared").WorktreeCleanupRunReport[]>;

  /** Keep the default branch current (specs/worktrees.md, row 3040). Fast-forward only; skips and explains otherwise. */
  autoPullDefaultBranch(params: GitDefaultBranchPullRequest): Promise<GitDefaultBranchPullResult>;

  // Update from base (specs/worktrees.md, "Update from base"). Fetches and merges or rebases; never pushes.
  getBaseSyncState(params: GitRepositoryRequest): Promise<GitBaseSyncState>;
  syncWithBase(params: GitSyncWithBaseRequest): Promise<GitSyncWithBaseResult>;
  abortBaseSync(params: GitRepositoryRequest): Promise<GitAbortBaseSyncResult>;

  // GitHub pull request loop (specs/github.md). Tokens never leave the Host.
  getGitHubStatus(params: GitHubRequest): Promise<GitHubResult<GitHubStatus>>;
  getPullRequest(params: GitHubRequest): Promise<GitHubResult<GitHubPullRequest | null>>;
  /** One pull request of the project by number, however old (row 3140: the `#` picker resolves a full number). */
  getPullRequestByNumber(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubPullRequestDetails>>;
  /** Automatic commits after agent turns for a local project (specs/auto-commit.md). */
  getAutoCommit(params: AutoCommitWorkspaceRequest): Promise<AutoCommitState>;
  setAutoCommit(params: AutoCommitUpdateRequest): Promise<AutoCommitState>;
  /** The project's pull requests for the Pull requests view (specs/github.md). */
  listPullRequests(
    params: GitHubListPullRequestsRequest,
  ): Promise<GitHubResult<GitHubPullRequest[]>>;
  /** Viewer-scoped open PRs for the review inbox (specs/github-review-inbox.md). */
  listPullRequestReviewInbox(
    params: GitHubPullRequestReviewInboxRequest,
  ): Promise<GitHubResult<GitHubPullRequestReviewInboxItem[]>>;
  /** Per-file viewer review state; read only after the user expands the PR (specs/github-review-inbox.md). */
  getPullRequestReviewFiles(
    params: GitHubPullRequestReviewFilesRequest,
  ): Promise<GitHubResult<GitHubPullRequestReviewFile[]>>;
  /** Marks or unmarks one changed file as viewed on GitHub; only the user's click calls it (specs/github-review-inbox.md). */
  setPullRequestFileViewed(
    params: GitHubSetPullRequestFileViewedRequest,
  ): Promise<GitHubResult<GitHubPullRequestReviewFile>>;
  createPullRequest(
    params: GitHubCreatePullRequestRequest,
  ): Promise<GitHubResult<GitHubPullRequest>>;
  /** Edits a pull request's title and description; only the edit dialog calls it (rows 3043, 2171). */
  updatePullRequest(
    params: import("@orvlet/shared").GitHubUpdatePullRequestRequest,
  ): Promise<GitHubResult<{ number: number; title: string; body: string }>>;
  /** Requests reviewers picked in the pull request view; never removes one (row 3045). */
  requestPullRequestReviewers(
    params: import("@orvlet/shared").GitHubRequestPullRequestReviewersRequest,
  ): Promise<GitHubResult<{ number: number; reviewers: string[] }>>;
  /** Merges after the user's confirmation in the merge dialog; GitHub refuses when the head moved. */
  mergePullRequest(params: import("@orvlet/shared").GitHubMergePullRequestRequest): Promise<GitHubResult<{ number: number; removedCredits?: string[] }>>;
  /** Enables GitHub auto-merge pinned to the confirmed head commit (specs/agent-pr-ci-mcp-tools.md). */
  enablePullRequestAutoMerge(params: import("@orvlet/shared").GitHubMergePullRequestRequest): Promise<GitHubResult<{ number: number }>>;
  /** What removing agent credits would change in the merge message (row 3050), shown before the user confirms. */
  previewMergeMessage(params: import("@orvlet/shared").GitHubMergeMessagePreview): Promise<GitHubResult<import("@orvlet/shared").GitHubMergeMessagePreviewResult>>;
  /** Opens a reverting pull request for a merged pull request after the user confirmed it (row 3044); GitHub only. */
  revertPullRequest(params: import("@orvlet/shared").GitHubPullRequestNumberRequest): Promise<GitHubResult<import("@orvlet/shared").GitHubRevertPullRequestResult>>;
  /** Merges a pull request and the unmerged layers below it, then rebases the layers above (row 3049). */
  mergePullRequestStack(params: import("@orvlet/shared").GitHubPullRequestStackMergeRequest): Promise<GitHubResult<import("@orvlet/shared").GitHubPullRequestStackMergeResult>>;
  /** Pull requests linked to a task (row 3048, specs/linked-pull-requests.md). */
  listLinkedPullRequests(params: import("./linkedPullRequests.js").LinkedPullRequestTarget & { detected?: readonly import("@orvlet/shared").PullRequestLink[] }): Promise<GitHubResult<import("@orvlet/shared").LinkedPullRequestsView>>;
  linkPullRequest(params: import("./linkedPullRequests.js").LinkedPullRequestTarget & { reference: string }): Promise<GitHubResult<import("@orvlet/shared").LinkedPullRequestsView>>;
  unlinkPullRequest(params: import("./linkedPullRequests.js").LinkedPullRequestTarget & { key: string }): Promise<GitHubResult<import("@orvlet/shared").LinkedPullRequestsView>>;
  refreshLinkedPullRequests(params: import("./linkedPullRequests.js").LinkedPullRequestTarget & { trigger: import("@orvlet/shared").LinkedPullRequestRefreshTrigger }): Promise<GitHubResult<import("@orvlet/shared").LinkedPullRequestsView>>;
  replyToReviewComment(params: import("@orvlet/shared").GitHubReplyToReviewCommentRequest): Promise<GitHubResult<{ id: number }>>;
  /** Posts a plain conversation comment on a pull request (specs/agent-pr-ci-mcp-tools.md). */
  commentOnPullRequest(params: import("@orvlet/shared").GitHubCommentOnPullRequestRequest): Promise<GitHubResult<{ id: number }>>;
  /** Posts a reply inside a GraphQL review thread (specs/agent-pr-ci-mcp-tools.md). */
  replyToReviewThread(params: import("@orvlet/shared").GitHubReplyToReviewThreadRequest): Promise<GitHubResult<{ id: string }>>;
  /** Row 3184: repository labels matching the search text. */
  searchLabels(params: import("@orvlet/shared").GitHubLabelCandidatesRequest): Promise<GitHubResult<import("@orvlet/shared").GitHubLabelCandidate[]>>;
  /** Row 3184: adds or removes one label the user chose. */
  setPullRequestLabel(params: import("@orvlet/shared").GitHubSetPullRequestLabelRequest): Promise<GitHubResult<{ number: number; labels: string[] }>>;
  /** Row 3184: one reaction on a review comment. */
  reactToReviewComment(params: import("@orvlet/shared").GitHubReactToCommentRequest): Promise<GitHubResult<{ commentId: number; content: import("@orvlet/shared").GitHubReactionContent }>>;
  /** Row 3184: resolves or reopens a review thread. */
  setReviewThreadResolved(params: import("@orvlet/shared").GitHubResolveReviewThreadRequest): Promise<GitHubResult<{ threadId: string; resolved: boolean }>>;
  /** Row 3184: ticks one description checkbox against the description the user saw. */
  toggleDescriptionCheckbox(params: import("@orvlet/shared").GitHubToggleDescriptionCheckboxRequest): Promise<GitHubResult<{ number: number; body: string }>>;
  /** Row 3184: closes the chosen pull requests, each outcome carrying the host's error. */
  closePullRequests(params: import("@orvlet/shared").GitHubClosePullRequestsRequest): Promise<GitHubResult<import("@orvlet/shared").GitHubClosePullRequestsOutcome[]>>;
  /** Row 3184: fork workflow runs waiting for approval. */
  listWaitingWorkflowRuns(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<import("@orvlet/shared").GitHubWaitingWorkflowRun[]>>;
  /** Row 3184: approves one waiting fork workflow run. */
  approveWorkflowRun(params: import("@orvlet/shared").GitHubWorkflowRunApprovalRequest): Promise<GitHubResult<{ runId: number }>>;
  probeGitHubAuth(params: GitHubRequest): Promise<GitHubResult<import("@orvlet/shared").GitHubAuthProbe>>;
  markPullRequestReady(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  markPullRequestDraft(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  reopenPullRequest(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  deleteRemoteBranch(params: import("@orvlet/shared").GitHubDeleteRemoteBranchRequest): Promise<GitHubResult<{ branch: string }>>;
  getMergeOptions(params: GitHubRequest): Promise<GitHubResult<import("@orvlet/shared").GitHubMergeOptions>>;
  /** Reads a pull request or issue by URL without a clone (specs/github.md, "Viewing a link without cloning"). */
  viewGitHubItem(params: { url: string }): Promise<GitHubResult<import("@orvlet/shared/github-remote-item").GitHubRemoteItem>>;
  getPullRequestChecks(
    params: GitHubPullRequestNumberRequest,
  ): Promise<GitHubResult<GitHubCheck[]>>;
  /** Review threads with node ids, resolution and first comment (rows 1714, 3184). */
  getReviewThreads(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<import("@orvlet/shared").GitHubPullRequestReviewThreads>>;
  getPullRequestComments(
    params: GitHubPullRequestNumberRequest,
  ): Promise<GitHubResult<GitHubReviewComment[]>>;
  getPullRequestConversationComments(
    params: GitHubPullRequestNumberRequest,
  ): Promise<GitHubResult<import("@orvlet/shared").GitHubConversationComment[]>>;
  getPullRequestDiff(
    params: GitHubPullRequestNumberRequest,
  ): Promise<GitHubResult<{ text: string; truncated: boolean }>>;
  getFailedWorkflowRunLog(
    params: import("@orvlet/shared").GitHubFailedRunLogRequest,
  ): Promise<GitHubResult<string>>;
  rerunWorkflowRun(
    params: import("@orvlet/shared").GitHubRerunWorkflowRunRequest,
  ): Promise<GitHubResult<{ runId: string }>>;
  /** "Fix in Checks": failing check names and their reported output as a composer draft. */
  getFailingChecksDraft(
    params: GitHubPullRequestNumberRequest,
  ): Promise<GitHubResult<GitHubFixChecksDraft>>;
  getPullRequestReviewDiff(params: GitHubPullRequestReviewDiffRequest): Promise<GitHubResult<GitHubPullRequestReviewDiff>>;
  /** Approve / Comment / Request changes for the displayed head commit (specs/github.md). */
  submitPullRequestReview(
    params: GitHubSubmitPullRequestReviewRequest,
  ): Promise<GitHubResult<GitHubSubmittedReview>>;
  saveGitHubToken(params: GitHubSaveTokenRequest): Promise<GitHubResult<{ host: string }>>;
  clearGitHubToken(params: GitHubTokenRequest): Promise<GitHubResult<{ host: string }>>;

  /** Both versions of a changed image (specs/review-and-diff.md, "Image diff"). */
  getImageDiff(params: GitDiffQuery): Promise<GitImageDiffResult>;
  // Clone and Find repositories (specs/repository-clone-and-discovery.md); local Host only.
  cloneRepository(params: CloneRepositoryRequest): Promise<CloneRepositoryStart>;
  getCloneStatus(params: { cloneId: string }): Promise<CloneStatus | null>;
  cancelClone(params: { cloneId: string }): Promise<void>;
  getDefaultRepositorySearchFolders(): Promise<string[]>;
  findRepositories(params: RepositorySearchRequest): Promise<RepositorySearchResult>;

  /** Checks out a pull request into a new managed worktree; never pushes (specs/github.md). */
  checkoutPullRequest(
    params: GitHubCheckoutPullRequestRequest,
  ): Promise<GitHubResult<GitHubPullRequestCheckout>>;

  // Source-control forges (specs/source-control-forges.md): accounts, auth precedence and pull requests.
  forgeListHosts(): Promise<ForgeResult<ForgeHostStatus[]>>;
  forgeHostStatus(params: ForgeHostRequest): Promise<ForgeResult<ForgeHostStatus>>;
  forgeSaveToken(params: ForgeSaveTokenRequest): Promise<ForgeResult<ForgeHostStatus>>;
  forgeClearToken(params: ForgeHostRequest): Promise<ForgeResult<ForgeHostStatus>>;
  forgeUpdateHost(params: ForgeHostSettingsPatch): Promise<ForgeResult<ForgeHostStatus>>;
  forgeSetHostKind(params: { host: string; kind: ForgeKind | null; scheme?: "http" | "https" }): Promise<ForgeResult<null>>;
  forgeReferenceSuggestions(params: ForgeReferenceRequest): Promise<ForgeResult<ForgeReferenceSuggestion[]>>;
  forgeRepository(params: ForgeRepoRequest): Promise<ForgeResult<ForgeRepositoryInfo>>;
  forgeListPullRequests(params: ForgeListRequest): Promise<ForgeResult<ForgePullRequest[]>>;
  forgeGetPullRequest(params: ForgePullRequestRef): Promise<ForgeResult<{ pullRequest: ForgePullRequest; actions: ForgeCapability[] }>>;
  forgeCreatePullRequest(params: ForgeCreateRequest): Promise<ForgeResult<ForgePullRequest>>;
  forgeEditPullRequest(params: ForgeEditRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  forgeReviewPullRequest(params: ForgeReviewRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  forgeCommentOnLine(params: ForgeLineCommentRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  forgeRequestReviewers(params: ForgeReviewersRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  forgeMergePullRequest(params: ForgeMergeRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  forgeGetChecks(params: ForgePullRequestRef): Promise<ForgeResult<ForgeCheck[]>>;
  forgeReopenPullRequest(params: ForgePullRequestRef): Promise<ForgeResult<ForgeAcknowledgement>>;
  forgeRestackStack(params: ForgeRepoRequest & { stack: string; dryRun?: boolean }): Promise<ForgeResult<ForgeAcknowledgement>>;

  // GitLab merge requests in tasks (specs/gitlab-merge-requests.md); the user's existing glab auth is used.
  getGitLabMergeRequestForCurrentBranch(
    params: GitLabMergeRequestRequest,
  ): Promise<GitLabMergeRequestResult<GitLabMergeRequest | null>>;
  viewGitLabMergeRequestByUrl(
    params: GitLabMergeRequestByUrlRequest,
  ): Promise<GitLabMergeRequestResult<GitLabMergeRequest>>;
  startGitLabMergeRequestFromUrl(
    params: GitLabMergeRequestByUrlRequest,
  ): Promise<GitLabMergeRequestResult<GitLabMergeRequestCheckout>>;
}

export const IGitService = createServiceDescriptor<IGitService>(ServiceChannels.Git);
