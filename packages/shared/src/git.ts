import type { GitWorktreeReadiness } from "./worktree-readiness.js";
/* oxlint-disable eslint(max-lines) -- The Git service contract types (status, worktrees, GitHub) are one public surface shared by Host and UI. */
import { z } from "zod";
import type { Locale } from "./protocol.js";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";
import type { EnvironmentRunStatus, WorktreeEnvironmentResult } from "./environments.js";
import type { GitCommitGraphFilter } from "./git-history-workbench.js";
import type { SubmoduleInitMode } from "./worktree-submodule-init.js";

export type GitHeadRefType = "branch" | "detached";

export type GitChangeKind = "modified" | "added" | "deleted" | "renamed";

/** `commit`: one selected commit (specs/review-and-diff.md, "Scopes"); its diffs come with the dataset. */
export type GitChangeSourceId = "unstaged" | "staged" | "branch" | "commit" | "last-turn";

export type GitRepositoryChangeSourceId = Extract<
  GitChangeSourceId,
  "unstaged" | "staged" | "branch"
>;

export type GitChangeSectionId =
  | "staged"
  | "unstaged"
  | "untracked"
  | "conflicted"
  | "branch"
  | "last-turn";

export type GitDiffAvailability = "patch" | "binary" | "truncated" | "unavailable";

export type GitBranchMutationAction = "switch" | "create-and-switch";

export type GitBranchMutationIssueCode =
  | "invalid-branch-name"
  | "branch-already-exists"
  | "target-branch-not-found"
  | "tracked-changes-would-be-overwritten"
  | "untracked-changes-would-be-overwritten"
  | "conflicts-present"
  | "operation-in-progress"
  | "branch-in-other-worktree"
  | "worktree-folder-missing"
  | "unknown";

export interface GitRepositorySummary {
  workspacePath: string;
  repoRoot: string;
  workspaceInRepoPath: string;
  /** The data watcher determines Git boundaries; the UI workspace host platform determines workspace content watching. */
  autoRefreshWatchPaths: GitRepositoryAutoRefreshWatchPath[];
  branchName: string | null;
  trackingBranchName: string | null;
  headRefType: GitHeadRefType;
  ahead: number;
  behind: number;
  isDirty: boolean;
  isGitAvailable: boolean;
  isRepository: boolean;
}

export interface GitRepositoryAutoRefreshWatchPath {
  path: string;
  recursive: boolean;
}

export interface GitFileChange {
  path: string;
  repoRelativePath: string;
  workspaceRelativePath: string;
  x?: string;
  y?: string;
  kind: GitChangeKind;
  section: GitChangeSectionId;
  added: number;
  removed: number;
  isStaged: boolean;
  isUntracked: boolean;
  isConflicted: boolean;
}

export interface GitDiffRequest {
  path: string;
  staged?: boolean;
  sourceId?: GitChangeSourceId;
}

export interface GitDiffResult {
  path: string;
  availability: GitDiffAvailability;
  patch: string | null;
  beforeContent: string | null;
  afterContent: string | null;
  summary?: string | null;
}

export interface GitIdentity {
  userName: string | null;
  userEmail: string | null;
  nameSource: string | null;
  emailSource: string | null;
  scopeLabel?: string | null;
}

export interface GitRepositoryRequest {
  workspacePath: string;
  workspaceIdentity?: string;
}

export type GitCommitGraphRefKind = "branch" | "remote" | "tag" | "head";

export interface GitCommitGraphRef {
  name: string;
  kind: GitCommitGraphRefKind;
}

export interface GitCommitGraphCommit {
  hash: string;
  parents: string[];
  refs: GitCommitGraphRef[];
  subject: string;
  authorName: string | null;
  authoredAtMs: number | null;
}

export interface GitCommitGraphRequest extends GitRepositoryRequest {
  maxCount?: number;
  skip?: number;
  /** Author, message, path, date and branch-solo filters (specs/git-graph-filter.md). */
  filter?: GitCommitGraphFilter;
}

export interface GitCommitGraphResult {
  commits: GitCommitGraphCommit[];
  hasMore: boolean;
}

export interface GitRefreshRequest extends GitRepositoryRequest {
  includeIdentity?: boolean;
  includeBranchComparison?: boolean;
}

export type GitWorkspaceRepositoryKind = "not-repository" | "main-tree" | "linked-worktree";

export interface GitWorkspaceRepositoryInfo {
  workspacePath: string;
  kind: GitWorkspaceRepositoryKind;
  isGitAvailable: boolean;
}

export interface GitSwitchBranchRequest extends GitRepositoryRequest {
  targetBranchName: string;
}

export interface GitCreateBranchRequest extends GitRepositoryRequest {
  branchName: string;
  startPoint?: string;
}

export interface GitChangesRequest extends GitRepositoryRequest {
  sourceId: Extract<GitRepositoryChangeSourceId, "unstaged" | "staged">;
}

export interface GitIgnoredPathsRequest extends GitRepositoryRequest {
  paths: string[];
}

export interface GitDiffQuery extends GitRepositoryRequest, GitDiffRequest {}

export interface GitBranchComparison {
  baseRef: string | null;
  headRef: string | null;
  comparisonLabel: string | null;
  /** The merge base of `baseRef` and `HEAD`, when the Host could resolve one. */
  baseCommit?: string | null;
  changes: GitFileChange[];
  /**
   * Only when the upstream is the branch's own remote ref (a published feature branch): the
   * repository's default branch on that remote and the commits the branch has beyond it
   * (specs/location-strip.md, "Base of a published branch").
   */
  defaultBase?: { ref: string; commitsAhead: number } | null;
}

export interface GitLocalBranch {
  name: string;
  isCurrent: boolean;
  upstreamName: string | null;
  commitHash: string | null;
  commitTimestampMs: number | null;
}

/** specs/branch-picker-remotes.md. */
export interface GitRemoteBranch {
  /** Branch name without the remote (may contain slashes). */
  name: string;
  /** `<remote>/<name>`. */
  ref: string;
  commitHash: string | null;
  commitTimestampMs: number | null;
}

export interface GitRemoteBranchGroup {
  /** Remote name; it may contain a slash. */
  remote: string;
  branches: GitRemoteBranch[];
}

export interface GitRemoteBranchListResult {
  remotes: GitRemoteBranchGroup[];
}

export interface GitFetchRemotesResult {
  status: "fetched" | "failed" | "skipped";
  /** Git's message when the fetch failed. */
  message: string;
}

export interface GitLocalBranchListResult {
  headRefType: GitHeadRefType;
  currentBranchName: string | null;
  branches: GitLocalBranch[];
}

export interface GitBranchMutationIssue {
  code: GitBranchMutationIssueCode;
  message: string;
  paths?: string[];
  detail?: string | null;
}

export interface GitBranchMutationResult {
  ok: boolean;
  action: GitBranchMutationAction;
  branchName: string | null;
  didChange: boolean;
  created: boolean;
  summary: GitRepositorySummary;
  issues: GitBranchMutationIssue[];
}

export interface GitPathMutationRequest extends GitRepositoryRequest {
  paths: string[];
}

export interface GitDiscardPathsRequest extends GitPathMutationRequest {
  staged?: boolean;
}

export interface GitCommitRequest extends GitRepositoryRequest {
  message: string;
  paths?: string[];
  stagedOnly?: boolean;
}

export interface GitCommitResult {
  commitHash: string;
  summary: GitRepositorySummary;
}

export interface GitGenerateCommitMessageRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  locale?: Locale;
  includeUnstaged?: boolean;
  currentSessionFilePaths?: string[];
  conversationContext?: GitCommitMessageConversationContext;
}

export interface GitCommitMessageConversationContext {
  sessionId?: string;
  omittedMessageCount?: number;
  messages: GitCommitMessageConversationMessage[];
}

export interface GitCommitMessageConversationMessage {
  role: "user" | "assistant";
  content: string;
}

export interface GitGenerateCommitMessageResult {
  message: string;
  providerId: string;
  model: string;
}

/** specs/commit-and-pr-instructions.md, "Draft pull request description". */
export interface GitGeneratePullRequestDescriptionRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  /** Defaults to the upstream's default branch, else main, else master. */
  baseRef?: string;
  /** Use the repository's PULL_REQUEST_TEMPLATE when it has one. Defaults to true. */
  useTemplate?: boolean;
}

/** A prefilled GitHub compare page for the current branch, for when the GitHub CLI cannot create the pull request. */
export interface GitPullRequestCompareUrlRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  base: string;
  title: string;
  body: string;
}

export interface GitPullRequestCompareUrlResult {
  url: string | null;
  /** Why there is no URL (no GitHub remote, detached HEAD); null when there is one. */
  reason: string | null;
}

export interface GitGeneratePullRequestDescriptionResult {
  title: string;
  body: string;
  baseRef: string;
  commitCount: number;
  /** The diff given to the model was cut. */
  truncated: boolean;
  /** Repository template the description follows, relative to the repository root; null when none. */
  templatePath: string | null;
  providerId: string;
  model: string;
}

export type GitProjectInstructionsStatus =
  | "used"
  | "missing"
  | "untrusted"
  | "not-local"
  | "invalid";

export interface GitProjectInstructionsFile {
  /** Relative to the project folder. */
  path: string;
  status: GitProjectInstructionsStatus;
  truncated: boolean;
  /** Present only when `status` is `used`. */
  text?: string;
}

export interface GitInstructionsRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
}

/** The commit and pull request instructions that apply to one workspace. */
export interface GitInstructionsView {
  userCommit: string;
  userPullRequest: string;
  projectCommit: GitProjectInstructionsFile;
  projectPullRequest: GitProjectInstructionsFile;
}

export interface GitPushRequest extends GitRepositoryRequest {}

export interface GitPushResult {
  branchName: string | null;
  trackingBranchName: string | null;
  remoteName: string | null;
  setUpstream: boolean;
  summary: GitRepositorySummary;
}

export interface GitRefreshResult {
  summary: GitRepositorySummary;
  identity: GitIdentity | null;
  unstagedChanges: GitFileChange[];
  stagedChanges: GitFileChange[];
  branchComparison: GitBranchComparison | null;
}

export type GitCheckpointScope = "workspace";

export type GitCheckpointConflictReason =
  | "content-mismatch"
  | "missing-in-worktree"
  | "unexpected-file-in-worktree"
  | "type-mismatch";

export interface GitCheckpointMeta {
  checkpointId: string;
  workspacePath: string;
  repoRoot: string;
  workspaceInRepoPath: string;
  createdAt: number;
  refName: string;
  commitOid: string;
  scope: GitCheckpointScope;
}

export interface GitCheckpointRequest extends GitRepositoryRequest {
  checkpointId: string;
}

export interface GitCheckpointDiffQuery extends GitRepositoryRequest {
  fromCheckpointId: string;
  toCheckpointId: string;
}

export interface GitCheckpointFileDiff {
  path: string;
  repoRelativePath: string;
  workspaceRelativePath: string;
  originalPath?: string | null;
  kind: GitChangeKind;
  added: number;
  removed: number;
}

export interface GitCheckpointDiff {
  fromCheckpointId: string;
  toCheckpointId: string;
  files: GitCheckpointFileDiff[];
}

export interface GitCheckpointRestoreQuery extends GitCheckpointDiffQuery {
  force?: boolean;
}

export interface GitCheckpointConflict {
  path: string;
  repoRelativePath: string;
  workspaceRelativePath: string;
  reason: GitCheckpointConflictReason;
}

export interface GitCheckpointRestoreResult {
  success: boolean;
  conflicts?: GitCheckpointConflict[];
  restoredPaths?: string[];
}

// ---------------------------------------------------------------------------
// Worktree tasks (specs/worktrees.md)
// ---------------------------------------------------------------------------

/** `attempt`: a best-of-N attempt worktree (specs/attempts.md); like `workflow`, it runs no environment setup. */
export type GitWorktreeCreatedBy = "user" | "workflow" | "attempt";

/** Host-owned metadata for an Orvlet-managed worktree; stored outside the checkout. */
export interface GitWorktreeMetadata {
  /** Exact Host creation operation and frozen request, for lost-reply reconciliation only. */
  creationOperation?: { id: string; request: string };
  /** Absent on historical metadata and workflow/attempt worktrees. */
  readiness?: GitWorktreeReadiness;
  version: 1;
  taskId: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  baseCommit: string;
  parentRepoRoot: string;
  parentWorkspacePath: string;
  /** Parent project's `workspaceIdentity?.trim() || workspacePath`; grouping only, never a merge key. */
  parentProjectIdentity: string;
  createdAt: string;
  createdBy: GitWorktreeCreatedBy;
  /** True when the source checkout's uncommitted changes were brought into the worktree. */
  carriedChanges?: boolean;
  /** The task this worktree continues (`/worktree`); informational, never a merge key. */
  continuedFrom?: GitWorktreeContinuedFrom;
  /** Cone-mode sparse checkout directories the worktree was created with. */
  sparsePaths?: string[];
  /**
   * A permanent worktree (specs/worktrees.md, "Permanent worktrees"): created from a project's menu to
   * stay. Orvlet never offers it for cleanup and never parks or removes it on its own.
   */
  permanent?: boolean;
  /** Archived worktree cleanup (specs/worktrees.md): when its tasks were archived, it was last opened, it was parked. */
  retention?: {
    archivedAt?: string;
    lastOpenedAt?: string;
    parkedAt?: string;
    parkReason?: "archived" | "keep-limit";
  };
}

// ---------------------------------------------------------------------------
// New project from nothing and publishing a local repository (row 3038, specs/project-create-and-publish.md)
// ---------------------------------------------------------------------------

export const PROJECT_NAME_MAX_CHARS = 60;

/** Why a new project's name is not usable, or null. Letters, digits, spaces, '.', '_' and '-'. */
export function validateNewProjectName(value: string): string | null {
  const name = value.trim();
  if (!name) return "Enter a name for the project.";
  if (name.length > PROJECT_NAME_MAX_CHARS) return `Use at most ${PROJECT_NAME_MAX_CHARS} characters.`;
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u.test(name)) return "Start with a letter or digit and use only letters, digits, spaces, '.', '_' and '-'.";
  if (name.endsWith(".") || name.endsWith(".git")) return "The name cannot end with '.' or '.git'.";
  return null;
}

/** The folder and hosted repository name for a project name: spaces become '-'. */
export function newProjectSlug(value: string): string {
  return value.trim().replace(/ +/gu, "-");
}

export interface GitCreateProjectRequest {
  name: string;
  /** Also create a private hosted repository after the first commit; the person confirmed it in the dialog. */
  publish?: { confirmed: true };
}

export interface GitCreateProjectResult {
  /** The new project folder inside Orvlet's data folder. */
  path: string;
  branch: string;
  commit: string;
  files: string[];
  /** Set when `publish` was asked for. */
  published?: GitPublishRepositoryResult;
}

export interface GitPublishRepositoryRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  /** Hosted repository name; defaults to the folder name. */
  name?: string;
  description?: string;
  /** The person confirmed creating a private repository on their own hosting account. */
  confirmed: true;
}

export interface GitPublishRepositoryResult {
  /** `pushed`: created, added as origin and pushed. `created-empty`: created and added as origin with nothing to push. */
  state: "pushed" | "created-empty";
  url: string;
  remote: string;
  branch: string | null;
  message: string;
}

/** The managed worktree a thread runs in, offered for removal with the thread (row 3053). */
export interface GitThreadWorktree {
  worktreePath: string;
  branch: string;
  /** The project the worktree belongs to; cleanup runs against it. */
  parentWorkspacePath: string;
  parentProjectIdentity: string;
  /** Other threads (besides the one asked about) that still have this worktree as their workspace. */
  sharedBy: number;
}

/** A task worktree was opened, or its tasks were archived or unarchived. */
export interface GitWorktreeUseRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  event: "opened" | "archived" | "unarchived";
}

/** A cleaned-up task worktree whose snapshot can be restored at its original path. */
export interface GitWorktreeParkedCheckout {
  recoveryId: string;
  /** The parent project the restore request names. */
  parentWorkspacePath: string;
  branch: string;
  parkedAt?: string;
  reason?: "archived" | "keep-limit";
}

export interface GitWorktreeRetentionPolicy {
  /** Park worktrees whose tasks were archived this many days ago and not opened since; null = off. */
  archivedAfterDays: number | null;
  /** Keep at most this many task worktrees per repository (most recently used first); null = no limit. */
  keepLimit: number | null;
  /** Worktrees open in a window, never parked. */
  excludePaths?: string[];
}

export interface GitWorktreeRetentionResult {
  parked: Array<{ worktreePath: string; branch: string; recoveryId: string; reason: "archived" | "keep-limit" }>;
  kept: Array<{ worktreePath: string; reason: string }>;
}

/** Source task of a continuation (specs/worktrees.md, "Continue a task in a new worktree"). */
export interface GitWorktreeContinuedFrom {
  sessionId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

/** Outcome of "Fetch before creating" (specs/worktrees.md, "Worktree settings"). */
export interface GitWorktreeFetchResult {
  status: "fetched" | "skipped" | "failed";
  remote?: string;
  message: string;
}

/** Outcome of bringing the source checkout's uncommitted changes into a new worktree. */
/** Outcome of writing a Git step checkpoint into a new worktree (row 3408). */
export interface GitWorktreeCheckpointRestoreResult {
  status: "restored" | "failed";
  checkpoint: string;
  /** Paths that differ from the worktree's base after the restore. */
  changedPaths: number;
  message?: string;
}

export interface GitWorktreeCarryResult {
  status: "carried" | "nothing-to-carry" | "failed";
  message: string;
  /** Tracked files restored from `git stash create`. */
  trackedFiles: number;
  copiedUntrackedFiles: string[];
  skippedUntrackedFiles: Array<{ path: string; reason: string }>;
}

export type GitWorktreeCleanupReason = "merged" | "unchanged";

export interface GitWorktreeCleanupCandidate {
  /** Opaque identity of the reviewed directory, metadata and Git checkout. */
  reviewStamp?: string;
  path: string;
  branch: string | null;
  reason: GitWorktreeCleanupReason;
  /** A ref that already contains the worktree's HEAD. */
  containedIn: string;
  createdAt: string | null;
  /** Disk space the worktree folder uses, in bytes; null when it could not be measured quickly (specs/worktrees.md). */
  sizeBytes?: number | null;
  /** The worktree's HEAD, so a caller can pin a later removal to it (row 3053). */
  headSha?: string;
  /** When the worktree was last opened (Host bookkeeping), else null. */
  lastOpenedAt?: string | null;
  /** Commits on HEAD that the default branch does not have; null when no default branch was found. */
  commitsAheadOfDefault?: number | null;
}

export interface GitWorktreeCleanupKept {
  path: string;
  branch: string | null;
  reason: string;
  /** Set when the only thing keeping it is that no other ref holds its commits (a squash merge leaves it so). */
  unmergedHeadSha?: string;
}

export interface GitWorktreeCleanupListRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  /** Unchanged worktrees count as old after this many days. */
  olderThanDays: number;
  /** Worktrees that must not be offered (the UI passes those with a running task). */
  excludePaths?: string[];
  /** Automatic cleanup (row 3053): an unchanged worktree is a candidate whatever its age. */
  ignoreAge?: boolean;
  /** Automatic cleanup: which local files keep a worktree (default `all`; see worktree-cleanup-policy). */
  protectLocalFiles?: "all" | "untracked" | "none";
  /**
   * Automatic cleanup: worktrees whose branch was merged by a pull request into the default branch at exactly
   * this head. They count as merged although no other ref holds their commits, and only while HEAD still equals it.
   */
  verifiedMerged?: Array<{ path: string; headSha: string; label: string }>;
}

export interface GitWorktreeCleanupListResult {
  candidates: GitWorktreeCleanupCandidate[];
  kept: GitWorktreeCleanupKept[];
}

export interface GitWorktreeCleanupRequest extends GitWorktreeCleanupListRequest {
  /** Manual review pins each selected path to its entry at the time the dialog opened. */
  reviewed?: Array<Pick<GitWorktreeCleanupCandidate, "path" | "reviewStamp">>;
  /** The paths the user confirmed; each is checked again before removal. */
  worktreePaths: string[];
}

export interface GitWorktreeCleanupResult {
  removed: string[];
  skipped: Array<{ path: string; reason: string }>;
  failed: Array<{ path: string; message: string }>;
}

export interface GitWorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  isMain: boolean;
  isBare: boolean;
  isDetached: boolean;
  locked: boolean;
  prunable: boolean;
  isManaged: boolean;
  isCurrent: boolean;
  isDirty: boolean | null;
  metadata: GitWorktreeMetadata | null;
}

export interface GitWorktreeListRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  includeDirtyState?: boolean;
}

export interface GitWorktreeListResult {
  repoRoot: string;
  managedRoot: string;
  worktrees: GitWorktreeEntry[];
}

export interface GitWorktreeCreateRequest extends GitRepositoryRequest {
  /** Host creation admission identity, persisted before Git side effects. */
  creationOperationId?: string;
  workspaceIdentity?: string;
  /** Free text the branch slug is derived from. */
  title?: string;
  taskId?: string;
  baseRef?: string;
  copyIncludedFiles?: boolean;
  createdBy?: GitWorktreeCreatedBy;
  /** Bring the checkout's staged, unstaged and untracked changes; the base must be HEAD. */
  carryUncommittedChanges?: boolean;
  /**
   * Retry from a Git step checkpoint (row 3408): a checkpoint commit whose tree is written into the new
   * worktree's files after it is created at `baseRef`; the index stays at `baseRef`. Not with a carry.
   */
  restoreTree?: string;
  /** A local historical retry runs without checkout hooks, generated branch names or environment setup. */
  trajectoryRetry?: true;
  /**
   * Orvlet's checkpoint store that holds `restoreTree` (row 3408): its objects are read through Git's
   * alternates for this restore only; it must be the store of this repository.
   */
  restoreTreeStore?: string;
  continuedFrom?: GitWorktreeContinuedFrom;
  /** Create a full checkout even when the "Sparse checkout paths" setting is set. */
  sparseCheckoutDisabled?: boolean;
  /** Explicit per-request cone-mode sparse checkout directories (validated relative repo paths). */
  sparseCheckout?: string[];
  /**
   * The SSH connection's Worktree folder (row 1919). The Host uses it only when it is an absolute path
   * outside the project; otherwise Settings → Git and the managed default apply.
   */
  worktreesFolderOverride?: string;
  /** A permanent worktree: never cleaned up, parked or removed automatically (user-created worktrees only). */
  permanent?: boolean;
}

/** Where a new worktree started (specs/worktrees.md, "Worktree settings", "Start new worktrees from"). */
export interface GitWorktreeBaseSelection {
  source: "request" | "head" | "remote-default";
  ref: string;
  /** Set when the remote default branch was asked for but is unknown. */
  message?: string;
}

/** Outcome of the "Initialize submodules in new worktrees" setting for one new worktree (row 3054). */
export interface GitWorktreeSubmoduleInitResult {
  status: "initialized" | "failed";
  /** The mode that ran for this worktree; `skip` never produces this result. */
  mode: Exclude<SubmoduleInitMode, "skip">;
  /** How many submodules `.gitmodules` declares. */
  count: number;
  message: string;
}

/** Outcome of the "Sparse checkout paths" setting for one new worktree. */
export interface GitWorktreeSparseCheckoutResult {
  status: "applied" | "skipped" | "failed";
  paths: string[];
  message: string;
}

/**
 * Outcome of asking the parent project's environment to set up a new worktree
 * (specs/worktrees.md, "Project environment setup and cleanup"). `started` does not mean finished.
 */
export type GitWorktreeEnvironmentSetup =
  | WorktreeEnvironmentResult
  | { status: "error"; message: string };

export interface GitWorktreeCreateResult {
  worktreePath: string;
  branch: string;
  baseCommit: string;
  metadata: GitWorktreeMetadata;
  copiedFiles: string[];
  skippedIncludes: Array<{ entry: string; reason: string }>;
  /**
   * `.worktreeinclude` matches left alone by rule (a symbolic link, a file Git does not ignore, a
   * destination that already exists). Unlike `skippedIncludes` they do not block readiness.
   */
  includeNotices?: Array<{ entry: string; reason: string }>;
  /** Absent when the Host has no environment hooks or the worktree was created by a workflow. */
  environmentSetup?: GitWorktreeEnvironmentSetup;
  /**
   * Whether the parent project's folder trust was copied to the worktree (specs/worktrees.md,
   * "Folder trust"). `error` means the worktree exists but will be prompted for like a new folder.
   * Absent when the Host has no folder trust store.
   */
  folderTrust?: GitWorktreeFolderTrust;
  /** Present when "Fetch before creating" applied to this request. */
  fetch?: GitWorktreeFetchResult;
  /** Present when the request asked to carry uncommitted changes. */
  carriedChanges?: GitWorktreeCarryResult;
  /** Present when the request named a checkpoint to restore (`restoreTree`). */
  checkpointRestore?: GitWorktreeCheckpointRestoreResult;
  /** The base the worktree started from and why. */
  baseSelection?: GitWorktreeBaseSelection;
  /** Present when the "Sparse checkout paths" setting is set. */
  sparseCheckout?: GitWorktreeSparseCheckoutResult;
  /** Present when submodule initialization ran for this worktree (row 3054). */
  submodules?: GitWorktreeSubmoduleInitResult;
  /** Present when a model-assisted branch naming mode applied (row 3041). */
  branchNaming?: GitWorktreeBranchNamingOutcome;
  /** Present when opt-in fast APFS worktree checkout was enabled for this creation (row 3296). */
  checkoutMode?: "fast-cache" | "git-worktree";
}

/** How the branch got its name when a model-assisted mode was on. */
export interface GitWorktreeBranchNamingOutcome {
  mode: "semantic" | "custom";
  /** `generated`: the model's name was used. `fallback`: the static-prefix branch was used and `message` says why. */
  source: "generated" | "fallback";
  message?: string;
}

export type GitWorktreeFolderTrust =
  | { status: "inherited" }
  | { status: "not-inherited" }
  | { status: "error"; message: string };

/** Outcome of the environment cleanup that ran before a worktree was removed. */
export interface GitWorktreeEnvironmentCleanup {
  /** `running` means the bounded wait elapsed and the removal was refused. */
  status: EnvironmentRunStatus | "not-configured" | "untrusted" | "invalid" | "error";
  message: string;
  runId?: string;
}

export interface GitWorktreeRemoveRequest extends GitRepositoryRequest {
  worktreePath: string;
  /** Sent only after the user confirmed that local worktree data, including ignored paths, will be lost. */
  discardChanges?: boolean;
  /**
   * Automatic cleanup (row 3053): the person chose that untracked and ignored files do not protect a worktree.
   * Removes it with them, but still refuses when any tracked file has uncommitted changes.
   */
  discardLocalFilesOnly?: boolean;
  deleteBranch?: boolean;
}

export type GitWorktreeOperationIssueCode =
  | "dirty"
  | "refused"
  | "not-repository"
  | "not-managed"
  | "invalid-request"
  | "failed";

export interface GitWorktreeRemoveResult {
  removed: boolean;
  issue?: { code: GitWorktreeOperationIssueCode; message: string; dirtyFileCount?: number };
  branchDeleted?: boolean;
  branchMessage?: string;
  /** Absent when no cleanup was attempted (no hooks, or the worktree directory was already gone). */
  environmentCleanup?: GitWorktreeEnvironmentCleanup;
}

export type GitWorktreeApplyMode = "merge" | "cherry-pick" | "squash";

export interface GitWorktreeApplyRequest extends GitRepositoryRequest {
  worktreePath: string;
  mode: GitWorktreeApplyMode;
  /** Squash only: the message of the one new commit; empty uses a generated summary. */
  squashMessage?: string;
  /**
   * Squash only: after a successful squash commit, remove the worktree and the branch Orvlet created
   * for it (its tip is kept as a backup ref). The user chose this in the apply dialog.
   */
  removeAfterApply?: boolean;
}

export type GitWorktreeApplyStatus = "applied" | "conflict" | "nothing-to-apply" | "refused";

export interface GitWorktreeApplyResult {
  status: GitWorktreeApplyStatus;
  message: string;
  appliedCommits: string[];
  conflictedPaths: string[];
  detail?: string;
  /** Squash: the new commit on the local checkout. */
  squashCommit?: string;
  /** Squash with removeAfterApply: what happened to the worktree and its branch. */
  cleanup?: { removed: boolean; branchDeleted: boolean; backupRef: string | null; message: string };
}

// Update from base (specs/worktrees.md, "Update from base"): fetch and merge or rebase the base
// branch into the task's own branch. Never pushes.
export type GitBaseSyncMode = "merge" | "rebase";

export interface GitBaseSyncState {
  /** The checkout's current branch; null when HEAD is detached or this is not a repository. */
  branch: string | null;
  /** The base the action proposes (remote default branch first); null when none was found. */
  suggestedBaseRef: string | null;
  /** Other bases that exist, most likely first; includes the suggestion. */
  candidates: string[];
  /** A merge, rebase or cherry-pick Git reports as in progress in this checkout. */
  operationInProgress: "merge" | "rebase" | "cherry-pick" | null;
  /** Unmerged paths of that operation. */
  conflictedPaths: string[];
}

export interface GitSyncWithBaseRequest extends GitRepositoryRequest {
  baseRef: string;
  mode: GitBaseSyncMode;
  /** Fetch the base from its remote first (default true). Ignored for a local base branch. */
  fetch?: boolean;
}

export type GitSyncWithBaseStatus = "updated" | "up-to-date" | "conflict" | "refused";

export interface GitSyncWithBaseResult {
  status: GitSyncWithBaseStatus;
  message: string;
  baseRef: string;
  /** The base commit that was merged or rebased onto. */
  baseCommit?: string;
  /** True when the base was fetched from its remote in this call. */
  fetched: boolean;
  /** Commits of the base the branch did not have. */
  incomingCommits: number;
  conflictedPaths: string[];
  operation?: GitBaseSyncMode;
  detail?: string;
}

export interface GitAbortBaseSyncResult {
  aborted: boolean;
  operation: GitBaseSyncMode | null;
  message: string;
}

export interface GitWorktreeAbortApplyResult {
  aborted: boolean;
  operation: "merge" | "cherry-pick" | null;
  message: string;
}

/** specs/non-git-projects.md. */
export type GitRepositoryClassification = "repo" | "initable" | "missing" | "notDirectory";

export interface GitInitializeRepositoryRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
}

export interface GitInitializeRepositoryResult {
  initialized: boolean;
  /** The empty initial commit was created. */
  committed: boolean;
  classification: GitRepositoryClassification;
  message: string;
}

export interface GitWorktreePruneResult {
  prunedMetadata: string[];
  orphanedDirectories: string[];
}

export interface GitWorktreeRemoveOrphanRequest extends GitRepositoryRequest {
  directory: string;
  confirm: boolean;
}

export interface GitWorktreeIncludeResult {
  exists: boolean;
  entries: string[];
}

/** Agent → Host reverse request for `isolation: "worktree"` workflow agents. */
export const orvletWorkflowWorktreeRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    workspace: orvletWorkspaceRefSchema,
    label: z.string().max(200).optional(),
  })
  .strict();
export type OrvletWorkflowWorktreeRequestParams = z.infer<
  typeof orvletWorkflowWorktreeRequestParamsSchema
>;

export const orvletWorkflowWorktreeResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      worktreePath: z.string().min(1),
      branch: z.string().min(1),
      baseCommit: z.string().min(1),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletWorkflowWorktreeResponse = z.infer<typeof orvletWorkflowWorktreeResponseSchema>;

// ---------------------------------------------------------------------------
// GitHub pull request loop (specs/github.md)
// ---------------------------------------------------------------------------

export type GitHubAuthMethod = "gh" | "token";

export type GitHubErrorCode =
  | "not-configured"
  | "gh-not-installed"
  | "auth"
  | "rate-limited"
  | "not-found"
  | "no-remote"
  | "not-repository"
  | "network"
  /** A review was confirmed for a head commit that is no longer the pull request's head. */
  | "head-moved"
  | "checkout-busy"
  | "failed";

/** specs/git-auth-problem-dialog.md: the answer of `gh auth status` with a bounded wait. */
export interface GitHubAuthProbe {
  /** `unknown` when the check did not answer in time: that is not the same as signed out. */
  state: "signed-in" | "signed-out" | "missing" | "unknown";
  /** gh's own output (redacted), for the dialog. */
  output: string;
  /** Seconds the probe waits before it reports `unknown`. */
  timeoutSeconds: number;
}

export interface GitHubError {
  code: GitHubErrorCode;
  message: string;
  /** ISO time when a rate limit resets, when GitHub reported it. */
  resetAt?: string;
}

export type GitHubResult<T> = { ok: true; value: T } | { ok: false; error: GitHubError };

export interface GitHubRepositoryRef {
  host: string;
  owner: string;
  repo: string;
  remoteName: string;
  isEnterprise: boolean;
}

export interface GitHubStatus {
  method: GitHubAuthMethod | null;
  ghInstalled: boolean;
  hasToken: boolean;
  repository: GitHubRepositoryRef | null;
  branchName: string | null;
}

export interface GitHubRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
}

/** The project's pull requests (specs/github.md, "Pull requests of the project"). */
export interface GitHubListPullRequestsRequest extends GitHubRequest {
  state?: "open" | "merged" | "closed" | "all";
}

export interface GitHubPullRequest {
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  url: string;
  baseRefName: string;
  headRefName: string;
  author: string | null;
  reviewDecision: string | null;
  mergeable: string | null;
  updatedAt: string | null;
  /** Head commit shown with the pull request; a submitted review applies to it. Absent from older Hosts. */
  headSha?: string | null;
  /** Description as written on the forge; the edit dialog starts from it (row 3043). Absent from older Hosts. */
  body?: string | null;
  /** Reviewers already requested: user logins, teams as `<org>/<slug>` (row 3045). Absent from older Hosts. */
  reviewRequests?: string[];
  /** Label names on the pull request (row 3184). Absent from older Hosts. */
  labels?: string[];
}

export type GitHubPullRequestReviewInboxFilter = "review-requested" | "assigned" | "authored";

export interface GitHubPullRequestReviewInboxRequest extends GitHubRequest {
  filter: GitHubPullRequestReviewInboxFilter;
}

export type GitHubPullRequestFileViewedState = "VIEWED" | "UNVIEWED" | "DISMISSED";

export interface GitHubPullRequestReviewFile {
  path: string;
  viewedState: GitHubPullRequestFileViewedState;
}

export interface GitHubPullRequestNumberRequest extends GitHubRequest {
  number: number;
}

export interface GitHubPullRequestReviewInboxItem extends GitHubPullRequest {
  /** Repository containing the PR head branch; null when GitHub no longer has that fork. */
  headRepositoryNameWithOwner: string | null;
  /** The base repository addressed by this workspace's GitHub remote. */
  baseRepositoryNameWithOwner: string;
}

export interface GitHubPullRequestReviewFilesRequest extends GitHubPullRequestNumberRequest {}

/** Mark or unmark one file of a pull request as viewed for the signed-in user (row 1780). */
export interface GitHubSetPullRequestFileViewedRequest extends GitHubPullRequestNumberRequest {
  /** The file's path as GitHub lists it in the pull request's changed files. */
  path: string;
  viewed: boolean;
}

/** "Check out PR #N" into a new worktree (specs/github.md, "Checking out a pull request"). */
export interface GitHubCheckoutPullRequestRequest extends GitHubRequest {
  /** `12`, `#12` or a pull request URL of the project's repository. */
  pullRequest: string;
}

export interface GitHubPullRequestCheckout {
  worktreePath: string;
  branch: string;
  number: number;
  title: string;
  url: string;
  author: string | null;
  headRefName: string;
  baseRefName: string;
  /** `git rev-parse HEAD` in the worktree after the checkout. */
  headSha: string;
  /** False when GitHub reported another head commit than the one checked out. */
  headMatches: boolean;
  additions: number;
  deletions: number;
  changedFiles: Array<{ path: string; additions: number; deletions: number }>;
  /** Text for the new task's draft; never sent automatically. */
  draftText: string;
  folderTrust?: GitWorktreeFolderTrust;
  environmentSetup?: GitWorktreeEnvironmentSetup;
}

export type GitHubCheckState = "pass" | "fail" | "pending" | "skipping" | "cancel";

export interface GitHubCheck {
  name: string;
  workflow: string | null;
  state: GitHubCheckState;
  link: string | null;
  startedAt: string | null;
  completedAt: string | null;
  description: string | null;
}

export interface GitHubReviewComment {
  id: number;
  author: string | null;
  path: string;
  line: number | null;
  startLine: number | null;
  diffHunk: string;
  body: string;
  url: string;
  createdAt: string;
}

/** A review thread of a pull request (row 1714, specs/review-feedback-memory.md). */
export interface GitHubReviewThread {
  /** GraphQL node id, needed to resolve or reopen the thread (row 3184). */
  id?: string;
  isResolved: boolean;
  isOutdated?: boolean;
  resolvedBy: string | null;
  path: string;
  /** Current diff line on the head commit when GitHub reports it. */
  line?: number | null;
  /** The line the thread is on in the commit it was written on (`originalLine`). */
  originalLine: number | null;
  /** The first comment of the thread. */
  comment: { id: string; author: string | null; body: string; url: string; originalCommit: string | null } | null;
  /** Up to the first 20 comments in the thread when returned by the GraphQL query (specs/agent-pr-ci-mcp-tools.md). */
  comments?: Array<{
    id: string;
    author: string | null;
    body: string;
    url: string;
    createdAt?: string | null;
    originalCommit: string | null;
  }>;
  moreComments?: boolean;
}

/** A plain conversation (issue) comment on a pull request (specs/agent-pr-ci-mcp-tools.md). */
export interface GitHubConversationComment {
  id: number;
  author: string | null;
  body: string;
  createdAt: string;
  url: string;
}

export interface GitHubCommentOnPullRequestRequest extends GitHubPullRequestNumberRequest {
  body: string;
}

export interface GitHubReplyToReviewThreadRequest extends GitHubPullRequestNumberRequest {
  /** GraphQL node id of the review thread (`PRRT_...`). */
  threadId: string;
  body: string;
}

export interface GitHubRerunWorkflowRunRequest extends GitHubRequest {
  /** GitHub Actions workflow run id. */
  runId: string;
  /** True to re-run only failed jobs (default true). */
  failedOnly?: boolean;
}

export interface GitHubPullRequestReviewThreads {
  number: number;
  title: string;
  headCommit: string;
  threads: GitHubReviewThread[];
  /** More than 100 threads: the rest were not read. */
  truncated: boolean;
}

export interface GitHubCreatePullRequestRequest extends GitHubRequest {
  title: string;
  body: string;
  base: string;
  draft: boolean;
}

/** Longest pull request title and body the Host accepts for an edit (row 3043). */
export const GITHUB_PULL_REQUEST_TITLE_MAX_LENGTH = 256;
export const GITHUB_PULL_REQUEST_BODY_MAX_LENGTH = 65_536;

/** Edit a pull request's title and description after creation (row 3043, specs/github.md). */
export interface GitHubUpdatePullRequestRequest extends GitHubPullRequestNumberRequest {
  title: string;
  body: string;
}

/** At most this many reviewers one request may name (row 3045). */
export const GITHUB_PULL_REQUEST_REVIEWERS_MAX_COUNT = 15;

/** Request reviewers from the pull request view (row 3045, specs/github.md): logins or `<org>/<team>`. */
export interface GitHubRequestPullRequestReviewersRequest extends GitHubPullRequestNumberRequest {
  reviewers: string[];
  /** The pull request author's login; the Host refuses a request that names them (row 3045). */
  author?: string | null;
}

/** One GitHub login or team slug segment: letters, digits and `-`, never leading/trailing `-`. */
const GITHUB_REVIEWER_SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;

/** A reviewer entry the Host accepts: a user login, or `<org>/<team-slug>` (row 3045). */
export function isGitHubReviewerEntry(value: string): boolean {
  const parts = value.trim().split("/");
  return parts.length <= 2 && parts.every((part) => GITHUB_REVIEWER_SEGMENT.test(part));
}

/** Splits accepted entries into REST `reviewers` (logins) and `team_reviewers` (slugs). */
export function splitGitHubReviewers(entries: readonly string[]): { reviewers: string[]; teamReviewers: string[] } {
  const reviewers: string[] = [];
  const teamReviewers: string[] = [];
  for (const entry of entries) {
    const trimmed = entry.trim();
    const slash = trimmed.indexOf("/");
    if (slash >= 0) teamReviewers.push(trimmed.slice(slash + 1));
    else reviewers.push(trimmed);
  }
  return { reviewers, teamReviewers };
}

/** One branch of a stack whose pull request is created or re-based (specs/git-branch-stacks.md). */
export interface GitHubBranchPullRequestEntry {
  head: string;
  base: string;
  title: string;
  body: string;
}

export interface GitHubBranchPullRequestsRequest extends GitHubRequest {
  entries: GitHubBranchPullRequestEntry[];
  draft: boolean;
}

/**
 * `created` opened a pull request, `updated` moved an existing one to the stack's base, and
 * `unchanged` found the open pull request already on that base.
 */
export interface GitHubBranchPullRequestOutcome {
  head: string;
  base: string;
  action: "created" | "updated" | "unchanged";
  number: number;
  url: string;
}

export interface GitHubTokenRequest extends GitHubRequest {
  /** Defaults to the host of the repository's remote. */
  host?: string;
}

export interface GitHubSaveTokenRequest extends GitHubTokenRequest {
  token: string;
}

/** Pull request plus the commit and merge facts a watch needs (specs/pull-request-watch.md). */
export interface GitHubPullRequestDetails extends GitHubPullRequest {
  headSha: string | null;
  baseSha: string | null;
  mergeStateStatus: string | null;
}

export interface GitHubReview {
  id: number;
  state: string;
  author: string | null;
  submittedAt: string | null;
}

/** "Fix in Checks": text for the task's composer, never sent by Orvlet (specs/pull-request-watch.md). */
export interface GitHubFixChecksDraft {
  text: string;
  /** Failing check names, `workflow / name` when the check has a workflow. */
  failingChecks: string[];
  /** Failed-run logs that were included (at most 3). */
  logRuns: number;
}

export interface GitHubFailedRunLogRequest extends GitHubRequest {
  /** GitHub Actions run id taken from a failing check's link. */
  runId: string;
}

export interface GitHubMergePullRequestRequest extends GitHubPullRequestNumberRequest {
  includeStack?: boolean;
  method: "merge" | "squash" | "rebase";
  /** The head commit the user confirmed; GitHub refuses the merge when the head moved. */
  headSha: string;
  /**
   * Remove recognized agent co-author and generated-by lines from the merge or squash commit message
   * (row 3050). Ignored for a rebase merge and for a repository with a merge queue.
   */
  removeAgentCredits?: boolean;
}

/** What `removeAgentCredits` would do for this pull request and method (row 3050). */
export interface GitHubMergeMessagePreview extends GitHubPullRequestNumberRequest {
  method: "merge" | "squash" | "rebase";
}
export interface GitHubMergeMessagePreviewResult {
  /** False when the setting cannot apply; `reason` says why (rebase, merge queue, unreadable). */
  applies: boolean;
  reason?: string;
  subject: string;
  /** The message that would be sent, with credits removed. */
  body: string;
  /** The exact lines that would be removed. */
  removed: string[];
}

/** Open a reverting pull request for a merged pull request (row 3044). */
export interface GitHubRevertPullRequestResult {
  /** The new pull request. */
  number: number;
  url: string;
  title: string;
}

/** specs/github-pull-request-stacks.md: one layer of a GitHub stack, merged bottom-up. */
export interface GitHubPullRequestStackMergeLayer {
  number: number;
  /** The head commit the user confirmed for this layer. */
  headSha: string;
  baseRefName: string;
}

/** A layer above the merged ones; it is retargeted and rebased on GitHub, never merged. */
export interface GitHubPullRequestStackRebaseLayer {
  number: number;
  baseRefName: string;
  headRefName: string;
}

export interface GitHubPullRequestStackMergeRequest extends GitHubRequest {
  method: "merge" | "squash" | "rebase";
  /** Unmerged layers from the lowest up to the selected pull request. */
  merge: GitHubPullRequestStackMergeLayer[];
  /** Layers above the selected one, lowest first. */
  rebase: GitHubPullRequestStackRebaseLayer[];
}

export type GitHubPullRequestStackLayerAction =
  | "merged"
  | "queued"
  | "failed"
  | "skipped"
  | "rebased";

export interface GitHubPullRequestStackLayerOutcome {
  number: number;
  role: "merge" | "rebase";
  action: GitHubPullRequestStackLayerAction;
  message: string;
}

export interface GitHubPullRequestStackMergeResult {
  /** True only when every layer finished (merged or rebased) with nothing queued, failed or skipped. */
  complete: boolean;
  layers: GitHubPullRequestStackLayerOutcome[];
}

/** A pull request read by repository for the linked pull requests panel (row 3048). */
export interface GitHubReadLinkedPullRequestRequest extends GitHubRequest {
  number: number;
  /** Default to the project's own repository; the host must be the project's host. */
  host?: string;
  owner?: string;
  repo?: string;
}

export interface GitHubLinkedPullRequestFacts {
  host: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  headRefName: string;
  baseRefName: string;
  state: "open" | "closed" | "merged";
}

/** Moves a pull request onto another base branch (row 3049). */
export interface GitHubRetargetPullRequestRequest extends GitHubPullRequestNumberRequest {
  base: string;
}

/** specs/pr-follow-up-actions.md: the repository's allowed merge methods. */
/** specs/review-verdicts.md: one reply to a review comment's thread. */
export interface GitHubReplyToReviewCommentRequest extends GitHubPullRequestNumberRequest {
  commentId: number;
  body: string;
}

/** Row 3184 (specs/github.md): labels, reactions, threads and description checkboxes on a pull request. */
export const GITHUB_REACTION_CONTENTS = ["+1", "-1", "laugh", "confused", "heart", "hooray", "rocket", "eyes"] as const;
export type GitHubReactionContent = (typeof GITHUB_REACTION_CONTENTS)[number];

export interface GitHubLabelCandidatesRequest extends GitHubRequest {
  query: string;
}
export interface GitHubLabelCandidate {
  name: string;
  color: string;
  description: string;
}
export interface GitHubSetPullRequestLabelRequest extends GitHubPullRequestNumberRequest {
  label: string;
  /** true adds the label, false removes it. */
  present: boolean;
}
export interface GitHubReactToCommentRequest extends GitHubPullRequestNumberRequest {
  /** A pull request review comment's database id. */
  commentId: number;
  content: GitHubReactionContent;
}
export interface GitHubResolveReviewThreadRequest extends GitHubPullRequestNumberRequest {
  /** The review thread's GraphQL node id (from getReviewThreads). */
  threadId: string;
  resolved: boolean;
}
export interface GitHubToggleDescriptionCheckboxRequest extends GitHubPullRequestNumberRequest {
  /** Zero-based index of the task-list item in the description. */
  index: number;
  checked: boolean;
  /** The description the user was looking at; the Host refuses when GitHub's copy differs. */
  expectedBody: string;
}
export interface GitHubClosePullRequestsRequest extends GitHubRequest {
  numbers: number[];
}
export interface GitHubClosePullRequestsOutcome {
  number: number;
  ok: boolean;
  error?: string;
}
export interface GitHubWorkflowRunApprovalRequest extends GitHubRequest {
  /** The waiting fork workflow run's id. */
  runId: number;
}
export interface GitHubWaitingWorkflowRun {
  id: number;
  name: string;
  actor: string;
  headSha: string;
  url: string;
}

/** One markdown task-list item (`- [ ] text`) outside fenced code, in order. */
export function findDescriptionCheckboxes(body: string): Array<{ index: number; offset: number; checked: boolean; text: string }> {
  const items: Array<{ index: number; offset: number; checked: boolean; text: string }> = [];
  let fence: string | null = null;
  let position = 0;
  for (const line of body.split("\n")) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/u.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!.charAt(0);
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
    } else if (fence === null) {
      const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\]\s+)(.*)$/u.exec(line);
      if (m) {
        items.push({ index: items.length, offset: position + m[1]!.length, checked: m[2] !== " ", text: m[4]!.replace(/\r$/u, "") });
      }
    }
    position += line.length + 1;
  }
  return items;
}

/** Flips one task-list item; null when the index does not exist. */
export function setDescriptionCheckbox(body: string, index: number, checked: boolean): string | null {
  const item = findDescriptionCheckboxes(body)[index];
  if (!item) return null;
  return `${body.slice(0, item.offset)}${checked ? "x" : " "}${body.slice(item.offset + 1)}`;
}

export interface GitHubMergeOptions {
  /** Allowed methods in squash, merge, rebase order. */
  methods: Array<"merge" | "squash" | "rebase">;
  /** GitHub deletes head branches on merge by itself. */
  deleteBranchOnMerge: boolean;
}

export interface GitHubDeleteRemoteBranchRequest extends GitHubRequest {
  /** Branch name on the repository, without `refs/heads/`. */
  branch: string;
}

export type GitHubPullRequestReviewEvent = "APPROVE" | "COMMENT" | "REQUEST_CHANGES";

/** Longest review body the Host accepts. */
export const GITHUB_REVIEW_BODY_MAX_LENGTH = 65_536;

export const GITHUB_REVIEW_INLINE_COMMENT_MAX_COUNT = 100;
export const GITHUB_REVIEW_DIFF_MAX_FILES = 3_000;
export const GITHUB_REVIEW_DIFF_MAX_PATCH_BYTES = 16 * 1024 * 1024;

/** Exact repository-relative GitHub paths; never normalize a review target. */
export const gitHubReviewPathSchema = z.string().min(1).max(4096).refine(
  (path) => !/[\\\u0000-\u001f\u007f]/u.test(path) && !path.startsWith("/") &&
    !/^[A-Za-z]:/u.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
  "Use an exact repository-relative file path.",
);
export const gitHubReviewInlineCommentSchema = z.object({
  path: gitHubReviewPathSchema,
  line: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  side: z.enum(["LEFT", "RIGHT"]),
  start_line: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  start_side: z.enum(["LEFT", "RIGHT"]).optional(),
  body: z.string().max(GITHUB_REVIEW_BODY_MAX_LENGTH).refine((body) => body.trim().length > 0),
}).strict();
export const gitHubReviewInlineCommentsSchema = z.array(gitHubReviewInlineCommentSchema).max(GITHUB_REVIEW_INLINE_COMMENT_MAX_COUNT);
export type GitHubReviewInlineComment = z.infer<typeof gitHubReviewInlineCommentSchema>;
export interface GitHubPullRequestReviewDiffRequest extends GitHubPullRequestNumberRequest { headSha: string; }
export const gitHubPullRequestReviewDiffSchema = z.object({
  headSha: z.string().regex(/^[0-9a-f]{40,64}$/u),
  files: z.array(z.object({
    path: gitHubReviewPathSchema,
    status: z.string().min(1).max(128),
    patch: z.string().max(GITHUB_REVIEW_DIFF_MAX_PATCH_BYTES - 1).nullable(),
  }).strict()).max(GITHUB_REVIEW_DIFF_MAX_FILES - 1),
}).strict();
export type GitHubPullRequestReviewDiff = z.infer<typeof gitHubPullRequestReviewDiffSchema>;

export interface GitHubSubmitPullRequestReviewRequest extends GitHubPullRequestNumberRequest {
  event: GitHubPullRequestReviewEvent;
  body: string;
  comments?: GitHubReviewInlineComment[];
  /** The head commit the user reviewed; the Host refuses when the pull request's head moved. */
  headSha: string;
}

export interface GitHubSubmittedReview {
  id: number;
  state: string;
  url: string | null;
}

// ---------------------------------------------------------------------------
// GitLab merge requests in tasks (specs/gitlab-merge-requests.md)
// ---------------------------------------------------------------------------

const gitLabMergeRequestPath = z.string().trim().min(1).max(4096);

export const gitLabMergeRequestRequestSchema = z
  .object({
    workspacePath: gitLabMergeRequestPath,
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
  })
  .strict();
export type GitLabMergeRequestRequest = z.infer<typeof gitLabMergeRequestRequestSchema>;

export const gitLabMergeRequestByUrlRequestSchema = gitLabMergeRequestRequestSchema
  .extend({ url: z.string().trim().min(1).max(8192).url() })
  .strict();
export type GitLabMergeRequestByUrlRequest = z.infer<typeof gitLabMergeRequestByUrlRequestSchema>;

export const gitLabMergeRequestStateSchema = z.enum(["open", "closed", "merged"]);
export type GitLabMergeRequestState = z.infer<typeof gitLabMergeRequestStateSchema>;

export const gitLabMergeRequestSchema = z
  .object({
    iid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    title: z.string().min(1).max(512),
    state: gitLabMergeRequestStateSchema,
    isDraft: z.boolean(),
    url: z.string().max(8192).url(),
    sourceBranch: z.string().min(1).max(1024),
    targetBranch: z.string().min(1).max(1024),
    author: z.string().max(256).nullable(),
    updatedAt: z.string().max(128).nullable(),
    headSha: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/iu)
      .nullable(),
    description: z.string().max(32_768),
  })
  .strict();
export type GitLabMergeRequest = z.infer<typeof gitLabMergeRequestSchema>;

export type GitLabMergeRequestErrorCode =
  | "glab-not-installed"
  | "auth"
  | "rate-limited"
  | "not-found"
  | "no-remote"
  | "not-repository"
  | "network"
  | "failed";

export const gitLabMergeRequestErrorSchema = z
  .object({
    code: z.enum([
      "glab-not-installed",
      "auth",
      "rate-limited",
      "not-found",
      "no-remote",
      "not-repository",
      "network",
      "failed",
    ]),
    message: z.string().max(4096),
  })
  .strict();
export type GitLabMergeRequestError = z.infer<typeof gitLabMergeRequestErrorSchema>;

export const gitLabMergeRequestFolderTrustSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("inherited") }).strict(),
  z.object({ status: z.literal("not-inherited") }).strict(),
  z.object({ status: z.literal("error"), message: z.string().max(4096) }).strict(),
]);

export const gitLabMergeRequestCheckoutSchema = gitLabMergeRequestSchema
  .extend({
    worktreePath: gitLabMergeRequestPath,
    branch: z.string().min(1).max(1024),
    checkedOutHeadSha: z.string().regex(/^[a-f0-9]{40,64}$/iu),
    headMatches: z.boolean(),
    draftText: z.string().max(16_384),
    folderTrust: gitLabMergeRequestFolderTrustSchema.optional(),
  })
  .strict();
export type GitLabMergeRequestCheckout = z.infer<typeof gitLabMergeRequestCheckoutSchema>;

export type GitLabMergeRequestResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: GitLabMergeRequestError };

export const gitLabMergeRequestResultSchema = <T extends z.ZodType>(valueSchema: T) =>
  z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value: valueSchema }).strict(),
    z.object({ ok: z.literal(false), error: gitLabMergeRequestErrorSchema }).strict(),
  ]);
