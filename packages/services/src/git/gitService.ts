import type { WorktreeParkingUseAdmission } from "@orvlet/shared";
import { withWorktreeOperationAdmission, worktreeOperationTarget } from "./worktreeParkingAdmission.js";
import { createGitBatchService } from "./gitBatchService.js";
import type { SharedCheckoutGuard } from "./sharedCheckoutGuard.js";
/* eslint-disable max-lines -- The Git service facade wires IGitService methods to their Host-owned sub-services. */
import { createGitIssueService } from "./gitIssueService.js";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { getDataBaseDir } from "../paths.js";
import {
  GitSubprocessCache,
  type GitSubprocessCacheScope,
} from "../runtime-scaling/gitSubprocessCache.js";
import type { GitBranchComparison, GitFileChange, GitChangeSectionId } from "@orvlet/shared";
import {
  autoCommitUpdateRequestSchema,
  autoCommitWorkspaceRequestSchema,
  isGitCommitGraphFilterActive,
} from "@orvlet/shared";
import {
  PROJECT_COMMIT_INSTRUCTIONS_FILE,
  PROJECT_PULL_REQUEST_INSTRUCTIONS_FILE,
} from "@orvlet/shared";
import { isPathInWorkspaceScope, normalizeGitPath, toWorkspaceRelativeGitPath } from "./config.js";
import { filterCommitMessageFilesByCurrentSession } from "./commitMessageFileScope.js";
import type { GitRepositoryTrustStore } from "./repositoryTrustStore.js";
import { withGitWorkspaceContext } from "./gitWorkspaceContext.js";
import type { IGitService } from "./git.js";
import type { GitCommitMessageGenerator } from "./gitCommitMessageGenerator.js";
import { createGitHunkService, type GitHunkService } from "./hunkService.js";
import { createGitConflictService, type GitConflictService } from "./conflictService.js";
import {
  createGitHubService,
  type GitHubCredentialStore,
  type GitHubService,
} from "./githubService.js";
import { createGitWorktreeService, type GitWorktreeService } from "./worktreeService.js";
import { createWorkspaceProviderService, type WorkspaceProviderService } from "./workspaceProviderService.js";
import { createGitBaseSyncService, type GitBaseSyncService } from "./baseSync.js";
import { createGitDefaultBranchPullService } from "./defaultBranchPull.js";
import {
  composeCommitInstructions,
  composePullRequestInstructions,
  type GitInstructionsReader,
} from "./gitInstructions.js";
import { fetchRemoteBranches, listRemoteBranches } from "./gitRemoteBranches.js";
import { initializeRepository } from "./gitInitializeRepository.js";
import { buildGithubCompareUrl } from "./gitPullRequestTemplate.js";
import { generatePullRequestDescription } from "./gitPullRequestDescription.js";
import {
  createGitCommandProvider,
  type GitCommandProvider,
} from "./providers/gitCommandProvider.js";
import { readRevisionReviewDiff } from "./revisionReview.js";
import { readReviewBranchCommits, readReviewCommit } from "./reviewCommits.js";
import { createGitReflogService } from "./reflogService.js";
import { createGitTagService } from "./tagService.js";
import { createGitStashService } from "./stashService.js";
import { createGitConflictPreviewService } from "./conflictPreviewService.js";
import { createGitHistoryWorkbench } from "./gitHistoryWorkbench.js";
import { createGitBranchStackStore, type GitBranchStackStore } from "./branchStackStore.js";
import type { AutoCommitStore } from "./autoCommitService.js";
import type { CheckSandboxProvider } from "./verifyCommand.js";
import { createGitImageDiffReader } from "./gitImageDiff.js";
import { createRepositoryCloneService, type RepositoryCloneService } from "./repositoryClone.js";
import {
  createRepositoryDiscoveryService,
  type RepositoryDiscoveryService,
} from "./repositoryDiscovery.js";
import { checkoutPullRequest } from "./pullRequestCheckout.js";
import { buildFixChecksDraft } from "./fixChecksDraft.js";
import { mergeConfirmedPullRequest } from "./pullRequestMerge.js";
import { mergePullRequestStack } from "./pullRequestStackMerge.js";
import { createLinkedPullRequestService } from "./linkedPullRequests.js";
import { createProjectFromNothing, publishRepository } from "./projectCreateAndPublish.js";
import { createReviewGuideService, type ReviewGuideService } from "./reviewGuide.js";
import { readRemoteOrigins } from "./remoteOrigins.js";
import { createForgeService, type ForgeService } from "./forge/forgeService.js";
import {
  createGitLabMergeRequestService,
  type GitLabMergeRequestService,
} from "./gitLabMergeRequests.js";
import {
  createGitCliRepo,
  type GitBranchComparisonChange,
  type GitBranchComparisonSnapshot,
  type GitCliRepo,
  type GitResolvedRepository,
  type GitStatusEntry,
  type GitStatusSnapshot,
} from "./repo/gitCliRepo.js";

function toAbsolutePath(repoRoot: string, repoRelativePath: string): string {
  return resolve(repoRoot, ...normalizeGitPath(repoRelativePath).split("/"));
}

function matchesWorkspaceScope(
  workspaceInRepoPath: string,
  entry: { path: string; originalPath: string | null },
): boolean {
  return (
    isPathInWorkspaceScope(entry.path, workspaceInRepoPath) ||
    (entry.originalPath ? isPathInWorkspaceScope(entry.originalPath, workspaceInRepoPath) : false)
  );
}

function buildFileChange(
  snapshot: GitStatusSnapshot,
  entry: GitStatusEntry,
  section: GitChangeSectionId,
  added: number,
  removed: number,
): GitFileChange {
  return {
    path: toAbsolutePath(snapshot.resolution.repoRoot, entry.path),
    repoRelativePath: entry.path,
    workspaceRelativePath: toWorkspaceRelativeGitPath(
      entry.path,
      snapshot.summary.workspaceInRepoPath,
    ),
    x: entry.x ?? undefined,
    y: entry.y ?? undefined,
    kind: entry.kind,
    section,
    added,
    removed,
    isStaged: section === "staged",
    isUntracked: section === "untracked",
    isConflicted: section === "conflicted",
  };
}

function shouldIncludeUntrackedChange(
  entry: GitStatusEntry,
  stat: { added: number; removed: number },
): boolean {
  // A large number of untracked empty files, broken links, or unreadable artifacts are common in the directory.
  // This kind of entry is not a reviewable text addition; otherwise it would show as +0/-0 in the Review Panels, polluting the list and slowing it down.
  // But in detailed status after truncation, Git will record directories ending with `/` to represent the entire untracked directory; it itself is not read,
  // The count must be 0, but the lower-level entry points for stage/discard must still be retained.
  return entry.path.endsWith("/") || stat.added > 0 || stat.removed > 0;
}

function toChangeForSource(
  snapshot: GitStatusSnapshot,
  entry: GitStatusEntry,
  sourceId: "unstaged" | "staged",
): GitFileChange | null {
  if (!matchesWorkspaceScope(snapshot.summary.workspaceInRepoPath, entry)) {
    return null;
  }

  if (sourceId === "staged") {
    if (entry.isUntracked || entry.isConflicted || !entry.x || entry.x === ".") {
      return null;
    }

    const stat = snapshot.stagedStats.get(entry.path) ?? {
      added: 0,
      removed: 0,
    };
    return buildFileChange(snapshot, entry, "staged", stat.added, stat.removed);
  }

  if (entry.isConflicted) {
    return buildFileChange(snapshot, entry, "conflicted", 0, 0);
  }

  if (entry.isUntracked) {
    const stat = snapshot.untrackedStats.get(entry.path) ?? {
      added: 0,
      removed: 0,
    };
    if (!shouldIncludeUntrackedChange(entry, stat)) {
      return null;
    }
    return buildFileChange(snapshot, entry, "untracked", stat.added, stat.removed);
  }

  if (!entry.y || entry.y === ".") {
    return null;
  }

  const stat = snapshot.unstagedStats.get(entry.path) ?? {
    added: 0,
    removed: 0,
  };
  return buildFileChange(snapshot, entry, "unstaged", stat.added, stat.removed);
}

function getChangesForSource(
  snapshot: GitStatusSnapshot,
  sourceId: "unstaged" | "staged",
): GitFileChange[] {
  return snapshot.entries
    .map((entry) => toChangeForSource(snapshot, entry, sourceId))
    .filter((entry): entry is GitFileChange => Boolean(entry));
}

function toBranchComparisonChange(
  snapshot: GitBranchComparisonSnapshot,
  change: GitBranchComparisonChange,
): GitFileChange | null {
  if (!matchesWorkspaceScope(snapshot.resolution.workspaceInRepoPath, change)) {
    return null;
  }

  return {
    path: toAbsolutePath(snapshot.resolution.repoRoot, change.path),
    repoRelativePath: change.path,
    workspaceRelativePath: toWorkspaceRelativeGitPath(
      change.path,
      snapshot.resolution.workspaceInRepoPath,
    ),
    kind: change.kind,
    section: "branch",
    added: change.added,
    removed: change.removed,
    isStaged: false,
    isUntracked: false,
    isConflicted: false,
  };
}

const COMMIT_MESSAGE_DIFF_FILE_LIMIT = 8;

function getCommitMessageDiffQueries(
  files: readonly GitFileChange[],
  includeUnstaged: boolean,
): Array<{ path: string; sourceId: "unstaged" | "staged" }> {
  const queries: Array<{ path: string; sourceId: "unstaged" | "staged" }> = [];
  for (const file of files.slice(0, COMMIT_MESSAGE_DIFF_FILE_LIMIT)) {
    if (file.section === "staged") {
      queries.push({ path: file.path, sourceId: "staged" });
      continue;
    }

    if (!includeUnstaged) {
      continue;
    }

    queries.push({ path: file.path, sourceId: "unstaged" });
  }
  return queries;
}

function toBranchComparisonView(snapshot: GitBranchComparisonSnapshot): GitBranchComparison {
  return {
    baseRef: snapshot.baseRef,
    headRef: snapshot.headRef,
    comparisonLabel: snapshot.comparisonLabel,
    ...(snapshot.baseCommit !== undefined ? { baseCommit: snapshot.baseCommit } : {}),
    changes: snapshot.changes
      .map((change) => toBranchComparisonChange(snapshot, change))
      .filter((change): change is GitFileChange => Boolean(change)),
    ...(snapshot.defaultBase !== undefined ? { defaultBase: snapshot.defaultBase } : {}),
  };
}

async function statStamp(path: string): Promise<string> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}`;
  } catch {
    return "-";
  }
}

async function readGitMetadataStamp(resolution: GitResolvedRepository): Promise<string> {
  if (!resolution.isRepository || resolution.autoRefreshWatchPaths.length === 0) {
    return await statStamp(join(resolution.workspacePath, ".git"));
  }
  const gitDir = resolution.autoRefreshWatchPaths[0]!.path;
  const commonDir = resolution.autoRefreshWatchPaths[1]?.path ?? gitDir;
  const parts = await Promise.all([
    statStamp(gitDir),
    statStamp(join(gitDir, "HEAD")),
    statStamp(join(gitDir, "index")),
    statStamp(join(gitDir, "MERGE_HEAD")),
    statStamp(join(gitDir, "REBASE_HEAD")),
    statStamp(join(commonDir, "logs", "HEAD")),
    statStamp(join(commonDir, "packed-refs")),
  ]);
  return parts.join("|");
}

const MUTATING_GIT_SERVICE_METHODS = new Set<keyof IGitService>([
  "runBatchRepository",
  "startInteractiveRebase",
  "controlGitOperation",
  "pickCommitHunks",
  "cherryPickCommits",
  "undoToCommit",
  "deleteUndoBackup",
  "runSubmoduleAction",
  "runLfsAction",
  "applyCommitSplit",
  "setBranchStackParent",
  "startBranchStackRestack",
  "controlBranchStackRestack",
  "createTag",
  "deleteTag",
  "pushTag",
  "fetchRemoteBranches",
  "recoverReflogCommit",
  "mutateStash",
  "switchBranch",
  "createBranchAndSwitch",
  "stagePaths",
  "unstagePaths",
  "discardPaths",
  "commit",
  "push",
  "applyHunks",
  "undoHunkRevert",
  "resolveConflictHunks",
  "saveConflictFile",
  "markConflictResolved",
  "parkWorktreeCheckout",
  "restoreParkedWorktree",
  "prepareWorktreeParking",
  "recoverWorktreeParking",
  "createWorktree",
  "retryWorktreeSetup",
  "repairWorktreeCheckout",
  "removeWorktree",
  "applyWorktree",
  "abortWorktreeApply",
  "initializeRepository",
  "pruneWorktrees",
  "createProviderWorkspace",
  "removeProviderWorkspace",
  "removeOrphanedWorktree",
  "cleanupWorktrees",
  "createProjectFromNothing",
  "publishRepository",
  "runWorktreeCleanupPolicy",
  "autoPullDefaultBranch",
  "syncWithBase",
  "abortBaseSync",
  "checkoutPullRequest",
  "forgeRestackStack",
  "startGitLabMergeRequestFromUrl",
]);

function withGitCacheInvalidation<T extends object>(
  service: T,
  onMutated: (method: string, params: unknown) => void,
): T {
  const wrapped: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(service)) {
    if (typeof value === "function" && MUTATING_GIT_SERVICE_METHODS.has(name as keyof IGitService)) {
      wrapped[name] = async (...args: unknown[]) => {
        try {
          return await (value as (...inner: unknown[]) => Promise<unknown>).apply(service, args);
        } finally {
          onMutated(name, args[0]);
        }
      };
    } else {
      wrapped[name] = value;
    }
  }
  return wrapped as T;
}

export function createGitService(options?: {
  parkingAdmission?: WorktreeParkingUseAdmission;
  /** Shared-checkout active-turn ref-switch admission guard (specs/worktrees.md, row 3291). */
  sharedCheckoutGuard?: SharedCheckoutGuard;
  /** Scoped read-only Git subprocess TTL cache (specs/runtime-scaling.md, row 3302). */
  subprocessCache?: GitSubprocessCache;
  repo?: GitCliRepo;
  /** Automatic commits after agent turns (specs/auto-commit.md). */
  autoCommitStore?: AutoCommitStore;
  /** Repository trust decisions for user Git actions (specs/git-hardening.md). */
  repositoryTrustStore?: GitRepositoryTrustStore;
  /** The command sandbox for split checks (tests); defaults to the project's. */
  checkSandbox?: CheckSandboxProvider;
  commitMessageGenerator?: GitCommitMessageGenerator;
  worktreeService?: GitWorktreeService;
  /** Workspace creation providers (row 3080). */
  workspaceProviderService?: WorkspaceProviderService;
  /** Automatic worktree cleanup (row 3053); the Host wires it with its task and runtime ports. */
  worktreeAutoCleanup?: import("./worktreeAutoCleanup.js").WorktreeAutoCleanup;
  /** How many threads other than `exceptTaskId` have this worktree as their workspace (row 3053). */
  otherThreadsInWorktree?: (worktreePath: string, exceptTaskId: string) => Promise<number>;
  /** Isolated Host journal store for branch stacks (tests); defaults to the private data root. */
  branchStackStore?: GitBranchStackStore;
  githubService?: GitHubService;
  gitLabMergeRequestService?: GitLabMergeRequestService;
  /** Forge accounts and pull requests (specs/source-control-forges.md). */
  forgeService?: ForgeService;
  hunkService?: GitHunkService;
  conflictService?: GitConflictService;
  /** Update from base (specs/worktrees.md, "Update from base"). */
  baseSyncService?: GitBaseSyncService;
  /** Host-owned OS-backed credential store for saved GitHub tokens (specs/github.md). */
  githubCredentialStore?: GitHubCredentialStore;
  /** Runs the read-only Git commands of `/review` (specs/multi-agent-commands.md). */
  commandProvider?: GitCommandProvider;
  cloneService?: RepositoryCloneService;
  discoveryService?: RepositoryDiscoveryService;
  /** Commit and pull request instructions (specs/commit-and-pr-instructions.md). */
  instructionsReader?: GitInstructionsReader;
  /** The "Remove agent credits when merging" setting (row 3050), read when a merge names no choice. */
  mergeCreditsDefault?: () => Promise<boolean>;
}): IGitService & { disposeAll(): void } {
  let revisionCommands = options?.commandProvider;
  const subprocessCache = options?.subprocessCache ?? new GitSubprocessCache();
  const repo =
    options?.repo ??
    createGitCliRepo(
      options?.commandProvider ? { commandProvider: options.commandProvider } : undefined,
    );
  const batch = createGitBatchService({ repo, commandProvider: options?.commandProvider });
  const defaultBranchPull = createGitDefaultBranchPullService({ batch, ...(options?.commandProvider ? { commandProvider: options.commandProvider } : {}) });
  const issues = createGitIssueService({ commandProvider: options?.commandProvider });
  const reflog = createGitReflogService({ repo, commandProvider: options?.commandProvider });
  const tags = createGitTagService({ repo, commandProvider: options?.commandProvider });
  const worktrees = options?.worktreeService ?? createGitWorktreeService();
  const workspaceProviders = options?.workspaceProviderService ?? createWorkspaceProviderService({ providers: async () => [] });
  const github =
    options?.githubService ??
    createGitHubService({
      ...(options?.githubCredentialStore ? { credentialStore: options.githubCredentialStore } : {}),
      ...(options?.sharedCheckoutGuard ? { sharedCheckoutGuard: options.sharedCheckoutGuard } : {}),
    });
  const linkedPullRequests = createLinkedPullRequestService(github);
  let guideService: ReviewGuideService | undefined;
  const reviewGuides = (): ReviewGuideService => {
    const generator = options?.commitMessageGenerator;
    if (!generator) throw new Error("Review guides are not available.");
    revisionCommands ??= createGitCommandProvider();
    guideService ??= createReviewGuideService({
      git: revisionCommands, github, model: generator,
      ...(options?.sharedCheckoutGuard ? { sharedCheckoutGuard: options.sharedCheckoutGuard } : {}),
    });
    return guideService;
  };
  const workbench = createGitHistoryWorkbench({
    repo,
    ...(options?.commandProvider ? { commandProvider: options.commandProvider } : {}),
    ...(options?.commitMessageGenerator ? { model: options.commitMessageGenerator } : {}),
    ...(options?.checkSandbox ? { sandbox: options.checkSandbox } : {}),
    worktrees,
    branchStackStore: options?.branchStackStore ?? createGitBranchStackStore(),
    github,
  });
  const stashes = createGitStashService({ repo, commandProvider: options?.commandProvider });
  const conflictPreview = createGitConflictPreviewService({
    repo,
    commandProvider: options?.commandProvider,
  });
  const hunks = options?.hunkService ?? createGitHunkService({ repo });
  const imageDiffs = createGitImageDiffReader();
  const clones = options?.cloneService ?? createRepositoryCloneService();
  const discovery = options?.discoveryService ?? createRepositoryDiscoveryService();
  const conflicts = options?.conflictService ?? createGitConflictService({ repo });
  const baseSync =
    options?.baseSyncService ??
    createGitBaseSyncService(
      options?.commandProvider ? { gitCommandProvider: options.commandProvider } : undefined,
    );
  const gitLabMergeRequests = options?.gitLabMergeRequestService ?? createGitLabMergeRequestService({
    worktrees,
    ...(options?.sharedCheckoutGuard ? { sharedCheckoutGuard: options.sharedCheckoutGuard } : {}),
    ...(options?.commandProvider ? { gitCommandProvider: options.commandProvider } : {}),
  });

  const forge = options?.forgeService ?? createForgeService({
    githubService: github,
    ...(options?.githubCredentialStore ? { credentialStore: options.githubCredentialStore } : {}),
    ...(options?.commandProvider ? { gitCommandProvider: options.commandProvider } : {}),
  });

  const knownRepoRoots = new Map<string, string>();
  const gitStamps = new Map<string, { stamp: string; identityRealm: string; repoRoot: string }>();

  const workspaceKeyOf = (target: { workspacePath: string; workspaceIdentity?: string }): string =>
    target.workspaceIdentity?.trim() || target.workspacePath;

  const toCacheScope = (
    target: { workspacePath: string; workspaceIdentity?: string },
    repoRoot: string,
  ): GitSubprocessCacheScope => ({
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity?.trim()
      ? { workspaceIdentity: target.workspaceIdentity.trim() }
      : {}),
    repoRoot,
  });

  const invalidateWorkspaceCache = (target: {
    workspacePath: string;
    workspaceIdentity?: string;
    repoRoot?: string;
  }): void => {
    const wsKey = workspaceKeyOf(target);
    const identityRealm = target.workspaceIdentity?.trim() || "";
    const repoRoot = target.repoRoot ?? knownRepoRoots.get(wsKey);
    knownRepoRoots.delete(wsKey);
    for (const [key, entry] of [...gitStamps.entries()]) {
      if (
        key === wsKey ||
        (identityRealm === "" && repoRoot && entry.identityRealm === "" && entry.repoRoot === repoRoot)
      ) {
        gitStamps.delete(key);
      }
    }
    repo.invalidate(target.workspacePath);
    subprocessCache.invalidateWorkspace({
      workspacePath: target.workspacePath,
      ...(identityRealm ? { workspaceIdentity: identityRealm } : {}),
      ...(repoRoot ? { repoRoot } : {}),
    });
  };

  const recordGitStamp = async (
    target: { workspacePath: string; workspaceIdentity?: string },
    resolution: GitResolvedRepository,
  ): Promise<void> => {
    const wsKey = workspaceKeyOf(target);
    knownRepoRoots.set(wsKey, resolution.repoRoot);
    gitStamps.set(wsKey, {
      stamp: await readGitMetadataStamp(resolution),
      identityRealm: target.workspaceIdentity?.trim() || "",
      repoRoot: resolution.repoRoot,
    });
  };

  const resolveScopedRepository = async (target: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<{ scope: GitSubprocessCacheScope; resolution: GitResolvedRepository }> => {
    const wsKey = workspaceKeyOf(target);
    const bootstrapScope = toCacheScope(target, target.workspacePath);
    let resolution = await subprocessCache.getOrLoad(bootstrapScope, "resolve-repository", () =>
      repo.resolveRepository(target.workspacePath),
    );
    const currentStamp = await readGitMetadataStamp(resolution);
    const previous = gitStamps.get(wsKey);
    if (previous !== undefined && previous.stamp !== currentStamp) {
      invalidateWorkspaceCache({ ...target, repoRoot: resolution.repoRoot });
      resolution = await subprocessCache.getOrLoad(bootstrapScope, "resolve-repository", () =>
        repo.resolveRepository(target.workspacePath),
      );
      await recordGitStamp(target, resolution);
    } else if (previous === undefined) {
      knownRepoRoots.set(wsKey, resolution.repoRoot);
      gitStamps.set(wsKey, {
        stamp: currentStamp,
        identityRealm: target.workspaceIdentity?.trim() || "",
        repoRoot: resolution.repoRoot,
      });
    }
    return { scope: toCacheScope(target, resolution.repoRoot), resolution };
  };

  const readCachedStatus = async (params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<GitStatusSnapshot> => {
    const { scope } = await resolveScopedRepository(params);
    return await subprocessCache.getOrLoad(scope, "status", async () => {
      const status = await repo.getStatus(params.workspacePath);
      await recordGitStamp(params, status.resolution);
      return status;
    });
  };

  const readCachedBranchComparison = async (params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<GitBranchComparisonSnapshot> => {
    const { scope } = await resolveScopedRepository(params);
    return await subprocessCache.getOrLoad(scope, "branch-comparison", async () => {
      const comparison = await repo.getBranchComparison(params.workspacePath);
      await recordGitStamp(params, comparison.resolution);
      return comparison;
    });
  };

  const invalidateAfterMutation = (method: string, rawParams: unknown): void => {
    if (method === "runWorktreeCleanupPolicy") {
      const dryRun =
        rawParams && typeof rawParams === "object" && (rawParams as { dryRun?: unknown }).dryRun === true;
      if (!dryRun) {
        knownRepoRoots.clear();
        gitStamps.clear();
        subprocessCache.clear();
      }
      return;
    }
    if (!rawParams || typeof rawParams !== "object") return;
    const record = rawParams as {
      workspacePath?: unknown;
      worktreePath?: unknown;
      workspaceIdentity?: unknown;
    };
    const workspaceIdentity =
      typeof record.workspaceIdentity === "string" && record.workspaceIdentity.trim()
        ? record.workspaceIdentity.trim()
        : undefined;
    if (typeof record.workspacePath === "string" && record.workspacePath) {
      invalidateWorkspaceCache({
        workspacePath: record.workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
    }
    if (typeof record.worktreePath === "string" && record.worktreePath) {
      invalidateWorkspaceCache({
        workspacePath: record.worktreePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
    }
  };

  // Each request's workspace identity reaches every Git call it makes (specs/git-hardening.md).
  const service: IGitService & { disposeAll(): void } = withGitWorkspaceContext(
    withGitCacheInvalidation(
      {
    ...issues,
    ...batch,
    ...defaultBranchPull,
    ...workbench.methods,
    async getAutoCommit(params) {
      if (!options?.autoCommitStore)
        throw new Error("Automatic commits are not available on this Host.");
      return await options.autoCommitStore.get(autoCommitWorkspaceRequestSchema.parse(params));
    },
    async setAutoCommit(params) {
      if (!options?.autoCommitStore)
        throw new Error("Automatic commits are not available on this Host.");
      const request = autoCommitUpdateRequestSchema.parse(params);
      return await options.autoCommitStore.setSettings(request, request.settings);
    },
    getReflog: reflog.getReflog,
    getStashes: stashes.getStashes,
    getConflictPreviewTargets: conflictPreview.getConflictPreviewTargets,
    previewBranchConflicts: conflictPreview.previewBranchConflicts,
    getStashPreview: stashes.getStashPreview,
    mutateStash: stashes.mutateStash,
    recoverReflogCommit: reflog.recoverReflogCommit,
    getHeadCommit: tags.getHeadCommit,
    listTagRemotes: tags.listTagRemotes,
    createTag: tags.createTag,
    deleteTag: tags.deleteTag,
    pushTag: tags.pushTag,
    async getRepositorySummary(params) {
      const status = await readCachedStatus(params);
      return status.summary;
    },

    async getWorkspaceRepositoryInfo(params) {
      return await repo.getWorkspaceRepositoryInfo(params.workspacePath);
    },

    async getLocalBranches(params) {
      return await repo.listLocalBranches(params.workspacePath);
    },

    async getRemoteOrigins(params) {
      return await readRemoteOrigins((revisionCommands ??= createGitCommandProvider()), params.workspacePath);
    },

    async getCommitGraph(params) {
      const filterArgs = isGitCommitGraphFilterActive(params.filter)
        ? await workbench.graphFilterArgs(params.workspacePath, params.filter!)
        : undefined;
      const snapshot = await repo.getCommitGraph(
        params.workspacePath,
        params.maxCount,
        params.skip,
        filterArgs,
      );
      return {
        commits: snapshot.commits,
        hasMore: snapshot.hasMore,
      };
    },

    async getRemoteBranches(params) {
      revisionCommands ??= createGitCommandProvider();
      return await listRemoteBranches(revisionCommands, params.workspacePath);
    },

    async fetchRemoteBranches(params) {
      revisionCommands ??= createGitCommandProvider();
      return await fetchRemoteBranches(revisionCommands, params.workspacePath);
    },

    async switchBranch(params) {
      if (options?.sharedCheckoutGuard) {
        const check = await options.sharedCheckoutGuard.checkRefSwitch(params);
        if (!check.allowed) {
          const status = await repo.getStatus(params.workspacePath);
          const message = check.message ?? "Another task is still working in this checkout.";
          return {
            ok: false,
            action: "switch",
            branchName: params.targetBranchName,
            didChange: false,
            created: false,
            summary: status.summary,
            issues: [{ code: "unknown", message, detail: message }],
          };
        }
      }
      return await repo.switchBranch(params.workspacePath, params.targetBranchName);
    },

    async createBranchAndSwitch(params) {
      if (options?.sharedCheckoutGuard) {
        const check = await options.sharedCheckoutGuard.checkRefSwitch(params);
        if (!check.allowed) {
          const status = await repo.getStatus(params.workspacePath);
          const message = check.message ?? "Another task is still working in this checkout.";
          return {
            ok: false,
            action: "create-and-switch",
            branchName: params.branchName,
            didChange: false,
            created: false,
            summary: status.summary,
            issues: [{ code: "unknown", message, detail: message }],
          };
        }
      }
      return await repo.createBranchAndSwitch(
        params.workspacePath,
        params.branchName,
        params.startPoint,
      );
    },

    async getChanges(params) {
      const status = await readCachedStatus(params);

      // The workspace can be a monorepo list, so the service is split into layers by action area.
      // This way repo continues to be responsible for parsing out Git's original state, and the upper level always gets data on the current workspace boundary.
      return getChangesForSource(status, params.sourceId);
    },

    async getIgnoredPaths(params) {
      return await repo.getIgnoredPaths(params.workspacePath, params.paths);
    },

    async getDiff(params) {
      return await repo.getDiff(params);
    },

    async getRevisionReviewDiff(params) {
      revisionCommands ??= createGitCommandProvider();
      return await readRevisionReviewDiff(revisionCommands, params);
    },

    async getReviewBranchCommits(params) {
      revisionCommands ??= createGitCommandProvider();
      return await readReviewBranchCommits(revisionCommands, params);
    },

    async resolveReviewCommit(params) {
      revisionCommands ??= createGitCommandProvider();
      return await readReviewCommit(revisionCommands, params);
    },

    async getBranchComparison(params): Promise<GitBranchComparison> {
      const comparison = await readCachedBranchComparison(params);
      return toBranchComparisonView(comparison);
    },

    async stagePaths(params) {
      await repo.stage(params.workspacePath, params.paths);
    },

    async unstagePaths(params) {
      await repo.unstage(params.workspacePath, params.paths);
    },

    async discardPaths(params) {
      await repo.discard(params.workspacePath, params.paths, params.staged ?? false);
    },

    async generateCommitMessage(params) {
      if (!options?.commitMessageGenerator) {
        throw new Error("Commit message generation is not available.");
      }

      const includeUnstaged = (params as { includeUnstaged?: boolean }).includeUnstaged ?? true;
      const status = await repo.getStatus(params.workspacePath);
      const unstagedChanges = includeUnstaged ? getChangesForSource(status, "unstaged") : [];
      const stagedChanges = getChangesForSource(status, "staged");
      const files = filterCommitMessageFilesByCurrentSession({
        files: [...unstagedChanges, ...stagedChanges],
        workspacePath: params.workspacePath,
        repoRoot: status.resolution.repoRoot,
        workspaceInRepoPath: status.resolution.workspaceInRepoPath,
        currentSessionFilePaths: params.currentSessionFilePaths,
      });
      if (files.length === 0) {
        throw new Error("There are no changes available to commit.");
      }

      const diffQueries = getCommitMessageDiffQueries(files, includeUnstaged);
      const diffResults = await Promise.allSettled(
        diffQueries.map((query) =>
          repo.getDiff({
            workspacePath: params.workspacePath,
            path: query.path,
            sourceId: query.sourceId,
          }),
        ),
      );
      const diffs = diffResults.flatMap((result) =>
        result.status === "fulfilled" && (result.value.patch || result.value.summary)
          ? [result.value]
          : [],
      );

      const instructions = options.instructionsReader
        ? composeCommitInstructions(
            await options.instructionsReader.read({
              workspacePath: params.workspacePath,
              ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
            }),
          )
        : "";
      return await options.commitMessageGenerator.generate({
        ...(instructions ? { instructions } : {}),
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        ...(params.locale ? { locale: params.locale } : {}),
        branchName: status.summary.branchName,
        files,
        diffs,
        ...(params.conversationContext ? { conversationContext: params.conversationContext } : {}),
      });
    },

    async getPullRequestCompareUrl(params) {
      revisionCommands ??= createGitCommandProvider();
      const run = (args: string[]) => revisionCommands!.run({ cwd: params.workspacePath, args });
      const branch = (await run(["branch", "--show-current"])).stdout.trim();
      if (!branch) return { url: null, reason: "HEAD is detached, so there is no branch to compare." };
      const upstream = await run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
      const remote = (upstream.exitCode === 0 ? upstream.stdout.trim().split("/")[0] : "") || "origin";
      const remoteUrl = (await run(["remote", "get-url", "--", remote])).stdout.trim();
      const url = remoteUrl
        ? buildGithubCompareUrl({ remoteUrl, baseRef: params.base, headRef: branch, title: params.title, body: params.body })
        : null;
      return url ? { url, reason: null } : { url: null, reason: "The remote is not a github.com repository." };
    },

    async generatePullRequestDescription(params) {
      const generator = options?.commitMessageGenerator;
      if (!generator) throw new Error("Pull request descriptions are not available.");
      revisionCommands ??= createGitCommandProvider();
      const target = {
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
      };
      const instructions = options.instructionsReader
        ? composePullRequestInstructions(await options.instructionsReader.read(target))
        : "";
      return await generatePullRequestDescription({
        git: revisionCommands,
        model: generator,
        request: params,
        ...(instructions ? { instructions } : {}),
      });
    },

    async getGitInstructions(params) {
      if (!options?.instructionsReader) {
        return {
          userCommit: "",
          userPullRequest: "",
          projectCommit: {
            path: PROJECT_COMMIT_INSTRUCTIONS_FILE,
            status: "missing",
            truncated: false,
          },
          projectPullRequest: {
            path: PROJECT_PULL_REQUEST_INSTRUCTIONS_FILE,
            status: "missing",
            truncated: false,
          },
        };
      }
      return await options.instructionsReader.read({
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
      });
    },

    async getRepositoryTrust(params) {
      if (!options?.repositoryTrustStore)
        throw new Error("Repository trust is not available on this Host.");
      return await options.repositoryTrustStore.get(params);
    },

    async setRepositoryTrust(params) {
      if (!options?.repositoryTrustStore)
        throw new Error("Repository trust is not available on this Host.");
      return await options.repositoryTrustStore.set(params);
    },

    async commit(params) {
      const result = await repo.commit(params.workspacePath, params.message, params.paths, {
        stagedOnly: params.stagedOnly,
      });
      const status = await repo.getStatus(params.workspacePath);
      return {
        commitHash: result.commitHash,
        summary: status.summary,
      };
    },

    async push(params) {
      const result = await repo.push(params.workspacePath);
      return result;
    },

    async getIdentity(params) {
      return await repo.getIdentity(params.workspacePath);
    },

    async refresh(params) {
      invalidateWorkspaceCache(params);
      const statusPromise = repo.getStatus(params.workspacePath);
      const identityPromise = params.includeIdentity
        ? repo.getIdentity(params.workspacePath)
        : Promise.resolve(null);
      const branchComparisonPromise = params.includeBranchComparison
        ? repo.getBranchComparison(params.workspacePath)
        : Promise.resolve(null);
      const [status, identity, branchComparisonSnapshot] = await Promise.all([
        statusPromise,
        identityPromise,
        branchComparisonPromise,
      ]);
      const bootstrapScope = toCacheScope(params, params.workspacePath);
      const repoScope = toCacheScope(params, status.resolution.repoRoot);
      subprocessCache.put(bootstrapScope, "resolve-repository", status.resolution);
      subprocessCache.put(repoScope, "status", status);
      if (branchComparisonSnapshot) {
        subprocessCache.put(repoScope, "branch-comparison", branchComparisonSnapshot);
      }
      await recordGitStamp(params, status.resolution);
      const branchComparison: GitBranchComparison | null = branchComparisonSnapshot
        ? toBranchComparisonView(branchComparisonSnapshot)
        : null;

      // The UI auto-update will use three RPCs: summary, unstaged, staged,
      // Each RPC re-runs git status once. When the agent writes the file, it will render the card
      // Repeated Git I/O and RPC in the log. A single refresh cuts three data sets in the status view.
      return {
        summary: status.summary,
        identity,
        unstagedChanges: getChangesForSource(status, "unstaged"),
        stagedChanges: getChangesForSource(status, "staged"),
        branchComparison,
      };
    },

    getDiffHunks: (params) => hunks.getDiffHunks(params),
    applyHunks: (params) => hunks.applyHunks(params),
    undoHunkRevert: (params) => hunks.undoHunkRevert(params),
    getBlame: (params) => hunks.getBlame(params),

    getConflictState: (params) => conflicts.getConflictState(params),
    getConflictFile: (params) => conflicts.getConflictFile(params),
    resolveConflictHunks: (params) => conflicts.resolveConflictHunks(params),
    saveConflictFile: (params) => conflicts.saveConflictFile(params),
    markConflictResolved: (params) => conflicts.markConflictResolved(params),

    parkWorktreeCheckout: (params) => worktrees.parkCheckout(params),
    restoreParkedWorktree: (params) => worktrees.restoreParked(params),
    prepareWorktreeParking: async (params) => {
      const { manifest } = await worktrees.prepareParking(params);
      return { recoveryId: manifest.recoveryId, createdAt: manifest.createdAt, branch: manifest.branch,
        sourceWorktreePath: manifest.worktreePath, sourceWorkspaceIdentity: manifest.workspaceIdentity,
        state: "captured", reclaimAllowed: false };
    },
    listWorktreeParkingCaptures: (params) => worktrees.listParking(params),
    recoverWorktreeParking: (params) => worktrees.recoverParking(params),
    listWorktrees: (params) => worktrees.list(params),
    createWorktree: (params) => worktrees.create(params),
    getWorktreeReadiness: (params) => worktrees.getReadiness(params),
    retryWorktreeSetup: (params) => worktrees.retrySetup(params),
    repairWorktreeCheckout: (params) => worktrees.repairCheckout(params),
    removeWorktree: (params) => worktrees.remove(params),
    applyWorktree: (params) => worktrees.apply(params),
    abortWorktreeApply: (params) => worktrees.abortApply(params),
    async initializeRepository(params) {
      revisionCommands ??= createGitCommandProvider();
      return await initializeRepository(revisionCommands, params);
    },
    pruneWorktrees: (params) => worktrees.prune(params),
    createProviderWorkspace: (params) => workspaceProviders.create(params),
    listProviderWorkspaces: (params) => workspaceProviders.list(params),
    removeProviderWorkspace: (params) => workspaceProviders.remove(params),
    removeOrphanedWorktree: (params) => worktrees.removeOrphan(params),
    readWorktreeInclude: (params) => worktrees.readInclude(params),
    noteWorktreeUse: (params) => worktrees.noteUse(params),
    getParkedWorktree: (params) => worktrees.findParked(params),
    listWorktreeCleanupCandidates: (params) => worktrees.listCleanupCandidates(params),
    cleanupWorktrees: (params) => worktrees.cleanup(params),
    getThreadWorktree: async (params) => {
      // A remote identity never maps to a local worktree path.
      if (params.workspaceIdentity?.trim()) return null;
      const info = await worktrees.describeThreadWorktree({ workspacePath: params.workspacePath });
      if (!info) return null;
      const others = await options?.otherThreadsInWorktree?.(info.worktreePath, params.taskId).catch(() => 1);
      return { ...info, sharedBy: others ?? 0 };
    },
    getReviewGuide: (params) => reviewGuides().getReviewGuide(params),
    getReviewGuideRun: (params) => reviewGuides().getReviewGuideRun(params),
    generateReviewGuide: (params) => reviewGuides().generateReviewGuide(params),
    startReviewGuides: (params) => reviewGuides().startReviewGuides(params),
    startReviewGuideRuns: (params) => reviewGuides().startReviewGuideRuns(params),
    getReviewGuideInstructions: (params) => reviewGuides().getReviewGuideInstructions(params),
    async createProjectFromNothing(params) {
      revisionCommands ??= createGitCommandProvider();
      return await createProjectFromNothing(revisionCommands, join(getDataBaseDir(), "Orvlet Projects"), params, github);
    },
    async publishRepository(params) {
      revisionCommands ??= createGitCommandProvider();
      return await publishRepository(revisionCommands, github, params);
    },
    runWorktreeCleanupPolicy: async (params) => {
      if (!options?.worktreeAutoCleanup) throw new Error("Automatic worktree cleanup is not available on this Host.");
      return await options.worktreeAutoCleanup.run({ trigger: "manual", ...(params.dryRun === true ? { dryRun: true } : {}) });
    },
    getWorktreeCleanupReports: async () => (options?.worktreeAutoCleanup ? await options.worktreeAutoCleanup.reports() : []),

    getBaseSyncState: async (params) => {
      const { scope, resolution } = await resolveScopedRepository(params);
      return await subprocessCache.getOrLoad(scope, "base-sync-state", async () => {
        const state = await baseSync.getState(params);
        await recordGitStamp(params, resolution);
        return state;
      });
    },
    async syncWithBase(params) {
      try {
        return await baseSync.sync(params);
      } finally {
        repo.invalidate(params.workspacePath);
      }
    },
    async abortBaseSync(params) {
      try {
        return await baseSync.abort(params);
      } finally {
        repo.invalidate(params.workspacePath);
      }
    },

    getGitHubStatus: (params) => github.getStatus(params),
    getPullRequest: (params) => github.getPullRequest(params),
    getPullRequestByNumber: (params) => github.getPullRequestDetails(params),
    listPullRequests: (params) => github.listPullRequests(params),
    listPullRequestReviewInbox: (params) => github.listPullRequestReviewInbox(params),
    getPullRequestReviewFiles: (params) => github.getPullRequestReviewFiles(params),
    setPullRequestFileViewed: (params) => github.setPullRequestFileViewed(params),
    createPullRequest: (params) => github.createPullRequest(params),
    updatePullRequest: (params) => github.updatePullRequest(params),
    requestPullRequestReviewers: (params) => github.requestPullRequestReviewers(params),
    // Merge needs the live head to equal the head the user confirmed, plus exact-head readiness (row 2067).
    mergePullRequest: async (params) =>
      mergeConfirmedPullRequest(github, {
        ...params,
        removeAgentCredits: params.removeAgentCredits ?? (await options?.mergeCreditsDefault?.().catch(() => false)) ?? false,
      }),
    enablePullRequestAutoMerge: (params) => github.enablePullRequestAutoMerge(params),
    previewMergeMessage: (params) => github.previewMergeMessage(params),
    revertPullRequest: (params) => github.revertPullRequest(params),
    mergePullRequestStack: (params) => mergePullRequestStack(github, params),
    listLinkedPullRequests: (params) => linkedPullRequests.listLinkedPullRequests(params),
    linkPullRequest: (params) => linkedPullRequests.linkPullRequest(params),
    unlinkPullRequest: (params) => linkedPullRequests.unlinkPullRequest(params),
    refreshLinkedPullRequests: (params) => linkedPullRequests.refreshLinkedPullRequests(params),
    replyToReviewComment: (params) => github.replyToReviewComment(params),
    commentOnPullRequest: (params) => github.commentOnPullRequest(params),
    replyToReviewThread: (params) => github.replyToReviewThread(params),
    searchLabels: (params) => github.searchLabels(params),
    setPullRequestLabel: (params) => github.setPullRequestLabel(params),
    reactToReviewComment: (params) => github.reactToReviewComment(params),
    setReviewThreadResolved: (params) => github.setReviewThreadResolved(params),
    toggleDescriptionCheckbox: (params) => github.toggleDescriptionCheckbox(params),
    closePullRequests: (params) => github.closePullRequests(params),
    listWaitingWorkflowRuns: (params) => github.listWaitingWorkflowRuns(params),
    approveWorkflowRun: (params) => github.approveWorkflowRun(params),
    probeGitHubAuth: (params) => github.probeAuth(params),
    markPullRequestReady: (params) => github.markPullRequestReady(params),
    markPullRequestDraft: (params) => github.markPullRequestDraft(params),
    reopenPullRequest: (params) => github.reopenPullRequest(params),
    deleteRemoteBranch: (params) => github.deleteRemoteBranch(params),
    getMergeOptions: (params) => github.getMergeOptions(params),
    viewGitHubItem: (params) => github.viewRemoteItem(params),
    getPullRequestChecks: (params) => github.getChecks(params),
    getPullRequestComments: (params) => github.getReviewComments(params),
    getPullRequestConversationComments: (params) => github.getConversationComments(params),
    getPullRequestDiff: (params) => github.getPullRequestDiff(params),
    getFailedWorkflowRunLog: (params) => github.getFailedRunLog(params),
    rerunWorkflowRun: (params) => github.rerunWorkflowRun(params),
    getReviewThreads: (params) => github.getReviewThreads(params),
    getFailingChecksDraft: (params) =>
      buildFixChecksDraft({ getChecks: (request) => github.getChecks(request), getFailedRunLog: (request) => github.getFailedRunLog(request) }, params),
    getPullRequestReviewDiff: (params) => github.getPullRequestReviewDiff(params),
    submitPullRequestReview: (params) => github.submitReview(params),
    saveGitHubToken: (params) => github.saveToken(params),
    clearGitHubToken: (params) => github.clearToken(params),

    getImageDiff: (params) => imageDiffs.getImageDiff(params),
    cloneRepository: (params) => clones.cloneRepository(params),
    getCloneStatus: (params) => clones.getCloneStatus(params),
    cancelClone: (params) => clones.cancelClone(params),
    getDefaultRepositorySearchFolders: () => discovery.getDefaultRepositorySearchFolders(),
    findRepositories: (params) => discovery.findRepositories(params),
    disposeAll: () => {
      knownRepoRoots.clear();
      gitStamps.clear();
      subprocessCache.clear();
      clones.disposeAll();
    },
    checkoutPullRequest: (params) =>
      checkoutPullRequest(
        {
          github,
          worktrees,
          ...(options?.sharedCheckoutGuard ? { sharedCheckoutGuard: options.sharedCheckoutGuard } : {}),
          git: (revisionCommands ??= createGitCommandProvider()),
        },
        params,
      ),
    forgeListHosts: () => forge.listHosts(),
    forgeHostStatus: (params) => forge.hostStatus(params),
    forgeSaveToken: (params) => forge.saveToken(params),
    forgeClearToken: (params) => forge.clearToken(params),
    forgeUpdateHost: (params) => forge.updateHost(params),
    forgeSetHostKind: (params) => forge.setHostKind(params),
    forgeReferenceSuggestions: (params) => forge.referenceSuggestions(params),
    forgeRepository: (params) => forge.repository(params),
    forgeListPullRequests: (params) => forge.list(params),
    forgeGetPullRequest: (params) => forge.get(params),
    forgeCreatePullRequest: (params) => forge.create(params),
    forgeEditPullRequest: (params) => forge.edit(params),
    forgeReviewPullRequest: (params) => forge.review(params),
    forgeCommentOnLine: (params) => forge.lineComment(params),
    forgeRequestReviewers: (params) => forge.requestReviewers(params),
    forgeMergePullRequest: (params) => forge.merge(params),
    forgeGetChecks: (params) => forge.checks(params),
    forgeReopenPullRequest: (params) => forge.reopen(params),
    forgeRevertPullRequest: (params) => forge.revert(params),
    forgeResolveDiscussion: (params) => forge.resolveDiscussion(params),
    forgeSetAllowCollaboration: (params) => forge.setAllowCollaboration(params),
    forgeRestackStack: (params) => forge.restack(params),
    getGitLabMergeRequestForCurrentBranch: (params) => gitLabMergeRequests.getForCurrentBranch(params),
    viewGitLabMergeRequestByUrl: (params) => gitLabMergeRequests.viewByUrl(params),
    startGitLabMergeRequestFromUrl: (params) => gitLabMergeRequests.startFromUrl(params),
      },
      invalidateAfterMutation,
    ),
  );
  return withWorktreeOperationAdmission(service, options?.parkingAdmission, (method, args) =>
    ["parkWorktreeCheckout", "restoreParkedWorktree", "prepareWorktreeParking", "recoverWorktreeParking", "listWorktreeParkingCaptures"].includes(method) ? null : (() => { const target = worktreeOperationTarget(args); return target ? { ...target, resource: "git" as const } : null; })());
}
