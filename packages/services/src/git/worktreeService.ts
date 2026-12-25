/* oxlint-disable eslint(max-lines) -- One Host-owned worktree lifecycle (create/list/remove/apply/cleanup); splitting would scatter its path-containment rules. */
import { getGitNullDevicePath } from "./config.js";
import type { WorktreeGitRunner } from "./worktreeCarry.js";
import { checkRetryCarry, checkpointStoreEnv, restoreCheckpointTree, verifyCheckpointCommit, WorktreeCheckpointRefusal } from "./worktreeCheckpointRestore.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  EnvironmentRunSnapshot,
  ProjectEnvironmentState,
  GitWorktreeReadiness,
  GitWorktreeReadinessRequest,
  GitWorktreeRetrySetupRequest,
  GitWorktreeRepairRequest,
  GitRepositoryRequest,
  GitWorktreeAbortApplyResult,
  GitWorktreeApplyRequest,
  GitWorktreeApplyResult,
  GitWorktreeCarryResult,
  GitWorktreeCleanupListRequest,
  GitWorktreeCleanupListResult,
  GitWorktreeCleanupRequest,
  GitWorktreeCleanupResult,
  GitWorktreeCreateRequest,
  GitWorktreeCreateResult,
  GitWorktreeEntry,
  GitWorktreeEnvironmentCleanup,
  GitWorktreeEnvironmentSetup,
  GitWorktreeFetchResult,
  GitWorktreeFolderTrust,
  GitWorktreeIncludeResult,
  GitWorktreeBaseSelection,
  GitWorktreeSparseCheckoutResult,
  GitWorktreeSubmoduleInitResult,
  SubmoduleInitMode,
  GitWorktreeUseRequest,
  GitWorktreeParkedCheckout,
  GitWorktreeRetentionPolicy,
  GitWorktreeRetentionResult,
  GitWorktreeListRequest,
  GitWorktreeListResult,
  GitWorktreeMetadata,
  GitWorktreeBranchNamingOutcome,
  GitThreadWorktree,
  GitWorktreePruneResult,
  GitWorktreeRemoveOrphanRequest,
  GitWorktreeRemoveRequest,
  GitWorktreeRemoveResult,
  OrvletWorkflowWorktreeRequestParams,
  OrvletWorkflowWorktreeResponse,
  ResolvedWorktreePreferences,
  WorktreeEnvironmentRequest,
  WorktreeEnvironmentResult,
} from "@orvlet/shared";
import { normalizeSshWorktreeFolder } from "@orvlet/shared";
import {
  gitWorktreeReadinessSchema,
  DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS,
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  gitBackupRefName,
  buildWorktreeBranchNamePrompt,
  parseGeneratedBranchName,
  worktreeBranchNamingSettingSchema,
  validateSubmoduleUrl,
  validateWorktreeBranchPrefix,
  validateWorktreeSparsePaths,
} from "@orvlet/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { getOrvletDataRootDir } from "../paths.js";
import {
  userInitiatedTrust,
  createGitCommandProvider,
  type GitCommandExecutionResult,
  type GitCommandProvider,
} from "./providers/gitCommandProvider.js";
import {
  captureUncommittedChanges,
  restoreUncommittedChanges,
  WorktreeCarryRefusal,
  type CapturedChanges,
} from "./worktreeCarry.js";
import { captureWorktreeParking, worktreeParkingRequestSchema, type WorktreeParkingRequest, type WorktreeParkingCapture } from "./worktreeParking.js";
import { gitWorktreeParkingRecoveryRequestSchema, gitWorktreeParkingListRequestSchema, type GitWorktreeParkingListRequest, type GitWorktreeParkingListResult, type GitWorktreeParkingRecoveryRequest, type GitWorktreeParkingRecoveryResult } from "@orvlet/shared";
import { readParkingRecoveryRecord, writeParkingRecoveryRecord, restoreParkingContent, verifyParkingContent } from "./worktreeParkingRecovery.js";
import { verifyWorktreeParkingCapture } from "./worktreeParking.js";
import type { WorktreeParkingActivityReader } from "./worktreeParkingActivity.js";
import { createWorktreeParkingAdmission } from "./worktreeParkingAdmission.js";
import { assertPathNotParked, readParkingReclaimJournal, writeParkingReclaimJournal, reclaimParkingCheckout, restoreParkedCheckout } from "./worktreeParkingReclaim.js";
import { cleanupDirectoryIdentity, evaluateWorktreeCleanup } from "./worktreeCleanup.js";
import {
  createApfsFastWorktreeCache,
  type ApfsCloneEntry,
  type ApfsFastWorktreeCache,
} from "./apfsFastWorktreeCache.js";

/** Spec: specs/worktrees.md */

const WORKTREE_INCLUDE_FILE = ".worktreeinclude";
const INCLUDE_MAX_FILE_BYTES = 5 * 1024 * 1024;
const INCLUDE_MAX_FILES = 200;
const LONG_GIT_TIMEOUT_MS = 120_000;
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const FETCH_TIMEOUT_MS = 60_000;
/** Submodule update can fetch every declared submodule; the same bound as the Submodules view. */
const SUBMODULE_UPDATE_TIMEOUT_MS = 10 * 60_000;
const META_DIR = ".meta";
/** Bounded wait for transient Host use permits before exclusive parking admission. */
const PARKING_ADMISSION_SETTLE_MS = 3_000;
/** Bound on waiting for an environment cleanup script before removing a worktree. */
export const WORKTREE_CLEANUP_WAIT_MS = 120_000;

export interface GitWorktreeService {
  list(request: GitWorktreeListRequest): Promise<GitWorktreeListResult>;
  create(request: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult>;
  /** Exact owner-bound proof only; never creates, deletes or reruns setup. */
  reconcileCreation(request: GitWorktreeCreateRequest): Promise<{ worktreePath: string; branch: string } | null>;
  getReadiness(request: GitWorktreeReadinessRequest, wait?: boolean): Promise<GitWorktreeReadiness | null>;
  retrySetup(request: GitWorktreeRetrySetupRequest): Promise<GitWorktreeReadiness>;
  repairCheckout(request: GitWorktreeRepairRequest): Promise<GitWorktreeReadiness>;
  remove(request: GitWorktreeRemoveRequest): Promise<GitWorktreeRemoveResult>;
  apply(request: GitWorktreeApplyRequest): Promise<GitWorktreeApplyResult>;
  abortApply(request: GitRepositoryRequest): Promise<GitWorktreeAbortApplyResult>;
  prune(request: GitRepositoryRequest): Promise<GitWorktreePruneResult>;
  removeOrphan(request: GitWorktreeRemoveOrphanRequest): Promise<{ removed: boolean; message: string }>;
  readInclude(request: GitRepositoryRequest): Promise<GitWorktreeIncludeResult>;
  /**
   * Read-only listing of orphaned directories across every bucket (storage cleanup preview). A bucket is
   * inspected only when its metadata names a repository that still resolves to that bucket; nothing is
   * pruned or removed here.
   */
  listOrphansAcrossRepositories(): Promise<Array<{ directory: string; repoRoot: string }>>;
  /** Clean, merged or old unchanged worktrees the user may remove (specs/worktrees.md). Read-only. */
  listCleanupCandidates(request: GitWorktreeCleanupListRequest): Promise<GitWorktreeCleanupListResult>;
  /** Removes the confirmed paths that are still candidates, through {@link remove}; branches are kept. */
  cleanup(request: GitWorktreeCleanupRequest): Promise<GitWorktreeCleanupResult>;
  /** Verified capture only; never authorizes checkout removal (row 1447). */
  parkCheckout(request: WorktreeParkingRequest): Promise<import("@orvlet/shared").GitWorktreeParkingCaptureSummary>;
  restoreParked(request: GitWorktreeParkingRecoveryRequest): Promise<GitWorktreeParkingRecoveryResult>;
  prepareParking(request: WorktreeParkingRequest): Promise<WorktreeParkingCapture>;
  listParking(request: GitWorktreeParkingListRequest): Promise<GitWorktreeParkingListResult>;
  recoverParking(request: GitWorktreeParkingRecoveryRequest): Promise<GitWorktreeParkingRecoveryResult>;
  createForWorkflow(params: OrvletWorkflowWorktreeRequestParams): Promise<OrvletWorkflowWorktreeResponse>;
  /** Records that a task worktree was opened, or its tasks archived or unarchived (specs/worktrees.md, "Archived worktree cleanup"). */
  noteUse(request: GitWorktreeUseRequest): Promise<{ recorded: boolean }>;
  /** The saved snapshot of a cleaned-up (parked) task worktree at this path, or null. */
  findParked(request: { workspacePath: string; workspaceIdentity?: string }): Promise<GitWorktreeParkedCheckout | null>;
  /** Parks (snapshot, then removes the checkout) archived or over-limit task worktrees; see the spec. */
  runRetention(policy: GitWorktreeRetentionPolicy, ports?: { hasUnarchivedTasks?(worktreePath: string): Promise<boolean> }): Promise<GitWorktreeRetentionResult>;
  /** The task worktree that `workspacePath` is, when it is an Orvlet-managed non-permanent one; else null (row 3053). */
  describeThreadWorktree(request: { workspacePath: string }): Promise<Omit<GitThreadWorktree, "sharedBy"> | null>;
  /** Every Orvlet-managed worktree whose folder exists, with its metadata, across repositories (row 3053). Read-only. */
  listManagedWorktrees(): Promise<GitWorktreeMetadata[]>;
  /** Synchronizes opt-in macOS APFS fast worktree checkout; disabling deletes the cache immediately (row 3296). */
  syncFastWorktreeCheckout(enabled: boolean): Promise<void>;
  /** Immediately deletes the macOS APFS fast worktree checkout cache directory (row 3296). */
  clearFastWorktreeCache(): Promise<void>;
}

/**
 * The project environment's worktree hooks (structurally `ProjectEnvironmentWorktreeHooks`,
 * specs/project-environments.md). Declared here so the Git module does not depend on the
 * environments implementation.
 */
export interface WorktreeEnvironmentHooks {
  getProjectEnvironment?(request: WorktreeEnvironmentRequest["project"]): Promise<ProjectEnvironmentState>;
  runWorktreeSetup(request: WorktreeEnvironmentRequest): Promise<WorktreeEnvironmentResult>;
  runWorktreeCleanup(request: WorktreeEnvironmentRequest): Promise<WorktreeEnvironmentResult>;
  waitForRun(runId: string, timeoutMs?: number): Promise<EnvironmentRunSnapshot | null>;
}

/**
 * Same-Host folder trust store (structurally `FolderTrustSettingsAccess.inheritWorktreeTrust`,
 * specs/worktrees.md, "Folder trust").
 */
export interface WorktreeFolderTrustInheritance {
  inheritWorktreeTrust(input: {
    parent: { workspacePath: string; workspaceIdentity?: string };
    worktreePath: string;
  }): Promise<{ inherited: boolean }>;
}

export interface GitWorktreeServiceOptions {
  /** Check current Host activity on review and on each removal. A failed check keeps the checkout. */
  liveWorktreePaths?: (paths: readonly string[]) => Promise<readonly string[]>;
  gitCommandProvider?: GitCommandProvider;
  /** Authoritative current owning-Host activity; missing/erroring reader refuses parking/recovery. */
  parkingActivity?: WorktreeParkingActivityReader;
  parkingAdmission?: ReturnType<typeof createWorktreeParkingAdmission>;
  externalParkingUse?: (path: string) => Promise<void>;
  /** Copies a trusted local parent's folder trust to worktrees created here. */
  folderTrust?: WorktreeFolderTrustInheritance;
  /** Same-Host environment hooks: setup after create, cleanup before remove (specs/worktrees.md). */
  environmentHooks?: WorktreeEnvironmentHooks;
  /** Overrides {@link WORKTREE_CLEANUP_WAIT_MS}; tests only. */
  cleanupWaitMs?: number;
  /** Root that holds `<repoHash>/<taskId>` buckets; defaults to `<dataBaseDir>/.orvlet/worktrees`. */
  managedRoot?: () => string;
  /** Override the agent checkpoint folder in isolated tests. */
  checkpointStoreRoot?: string;
  /** Settings → Git worktree preferences of this Host (specs/worktrees.md, "Worktree settings"). */
  preferences?: (project?: { workspacePath: string; workspaceIdentity?: string }) => Promise<Partial<ResolvedWorktreePreferences>>;
  /**
   * Asks the user's model for a branch name (row 3041). Returns its raw reply; may throw or time out.
   * Absent on a Host with no model, in which case the static-prefix branch is used.
   */
  branchNameGenerator?: (input: { workspacePath: string; workspaceIdentity?: string; prompt: string }) => Promise<string>;
  /** Overrides the branch-name generation timeout; tests only. */
  branchNameTimeoutMs?: number;
  /** Overrides the macOS APFS fast checkout cache directory; defaults to `<managedRoot>/.apfs-cache` (row 3296). */
  fastWorktreeCacheDir?: () => string;
  /** Overrides `process.platform` for APFS fast worktree checkout; tests only. */
  fastWorktreePlatform?: NodeJS.Platform;
  /** Overrides `/bin/cp -cpRP` entry cloner for APFS fast worktree checkout; tests only. */
  fastWorktreeCloneEntry?: ApfsCloneEntry;
  /** Injected APFS fast worktree checkout cache instance; tests only. */
  fastWorktreeCache?: ApfsFastWorktreeCache;
  now?: () => Date;
}

interface RepoContext {
  repoRoot: string;
  commonDir: string;
  repoHash: string;
  /** The default bucket: `<managedRoot>/<repoHash>`; metadata always lives here. */
  bucket: string;
}

interface ParsedWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  isBare: boolean;
  isDetached: boolean;
  locked: boolean;
  prunable: boolean;
}

export class GitWorktreeRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitWorktreeRequestError";
  }
}

/** `git -c` settings for worktrees created by workflows: no hooks, no fsmonitor. */
export const WORKFLOW_WORKTREE_GIT_CONFIG: readonly string[] = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "hook.post-checkout.enabled=false",
];

/**
 * Names of config-defined hooks from `git config --null --get-regexp '^hook\..*\.command$'`
 * (records are `key\nvalue\0`). Refuses a name that cannot be passed safely as `-c`.
 */
export function parseConfiguredHookNames(output: string): string[] {
  const names = new Set<string>();
  for (const record of output.split("\0")) {
    if (!record) continue;
    const key = record.split("\n", 1)[0] ?? "";
    const match = /^hook\.([\s\S]+)\.command$/u.exec(key);
    if (!match) continue;
    const name = match[1]!;
    if (/[=\r\n]/u.test(name)) {
      throw new GitWorktreeRequestError(`The repository configures a hook named ${JSON.stringify(name)}, which cannot be disabled safely.`);
    }
    names.add(name);
  }
  return [...names];
}

export function parseWorktreePorcelain(stdout: string): ParsedWorktree[] {
  const worktrees: ParsedWorktree[] = [];
  let current: ParsedWorktree | null = null;
  // `-z` terminates each field with NUL and each record with an extra NUL.
  for (const field of stdout.split("\0")) {
    if (field === "") {
      if (current) worktrees.push(current);
      current = null;
      continue;
    }
    const space = field.indexOf(" ");
    const key = space < 0 ? field : field.slice(0, space);
    const value = space < 0 ? "" : field.slice(space + 1);
    if (key === "worktree") {
      if (current) worktrees.push(current);
      current = {
        path: value,
        head: null,
        branch: null,
        isBare: false,
        isDetached: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (key === "HEAD") current.head = value || null;
    else if (key === "branch") current.branch = value.replace(/^refs\/heads\//, "") || null;
    else if (key === "bare") current.isBare = true;
    else if (key === "detached") current.isDetached = true;
    else if (key === "locked") current.locked = true;
    else if (key === "prunable") current.prunable = true;
  }
  if (current) worktrees.push(current);
  return worktrees;
}

export function toWorktreeBranchSlug(title: string | undefined): string {
  const slug = (title ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "task";
}

/** Validates one `.worktreeinclude` entry; returns a reason when it is rejected. */
export function validateWorktreeIncludeEntry(entry: string): string | null {
  if (entry.includes("\0")) return "contains a NUL character";
  if (isAbsolute(entry) || /^[A-Za-z]:[\\/]/.test(entry)) return "absolute paths are not allowed";
  if (entry.startsWith(":")) return "pathspec magic is not allowed";
  if (entry.split(/[\\/]/).includes("..")) return "'..' is not allowed";
  return null;
}

export function parseWorktreeInclude(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => line.replace(/^\.\/+/, ""));
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function realpathOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function describeGitFailure(result: GitCommandExecutionResult): string {
  if (result.timedOut) return "Git timed out.";
  return (result.stderr || result.stdout).trim() || `Git exited with code ${String(result.exitCode)}.`;
}

/** Error text without a trailing period, for embedding in a sentence. */
function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim().replace(/\.+$/, "");
}

/** The parent project a worktree's environment scripts come from (identity rule of specs/worktrees.md). */
function parentProjectRef(metadata: GitWorktreeMetadata): WorktreeEnvironmentRequest["project"] {
  const identity = metadata.parentProjectIdentity?.trim();
  return {
    workspacePath: metadata.parentWorkspacePath,
    ...(identity && identity !== metadata.parentWorkspacePath ? { workspaceIdentity: identity } : {}),
  };
}

function describeCleanupRun(run: EnvironmentRunSnapshot | null, runId: string): GitWorktreeEnvironmentCleanup {
  if (!run) return { status: "error", message: "The cleanup run could not be found.", runId };
  switch (run.status) {
    case "succeeded":
      return { status: "succeeded", message: "Cleanup finished.", runId };
    case "running":
      return {
        status: "running",
        message:
          "The cleanup script is still running. The worktree was not removed; remove it again after the cleanup finishes, or cancel the cleanup in the environment panel.",
        runId,
      };
    case "cancelled":
      return { status: "cancelled", message: "Cleanup was cancelled. Removal continued.", runId };
    case "failed":
      return {
        status: "failed",
        message: `Cleanup failed${run.error ? `: ${errorMessage(run.error)}` : run.exitCode !== null ? ` (exit code ${String(run.exitCode)})` : ""}. Removal continued.`,
        runId,
      };
  }
}

type ContinuedFrom = NonNullable<GitWorktreeMetadata["continuedFrom"]>;

function sanitizeContinuedFrom(value: ContinuedFrom): ContinuedFrom {
  const identity = value.workspaceIdentity?.trim();
  return {
    sessionId: String(value.sessionId).slice(0, 256),
    title: String(value.title).replace(/\s+/g, " ").trim().slice(0, 200),
    workspacePath: String(value.workspacePath).slice(0, 4096),
    ...(identity ? { workspaceIdentity: identity.slice(0, 4096) } : {}),
  };
}

function countPorcelainEntries(stdout: string): number {
  return porcelainEntries(stdout).length;
}

function porcelainEntries(stdout: string): string[] {
  return stdout.split("\0").filter((entry) => /^[ MADRCU?!T]{2} /.test(entry));
}

export function createGitWorktreeService(options?: GitWorktreeServiceOptions): GitWorktreeService {
  const git = options?.gitCommandProvider ?? createGitCommandProvider();
  const managedRoot = options?.managedRoot ?? (() => join(getOrvletDataRootDir(), "worktrees"));
  const fastWorktreeCacheDir = options?.fastWorktreeCacheDir ?? (() => join(managedRoot(), ".apfs-cache"));
  const apfsFastCache =
    options?.fastWorktreeCache ??
    createApfsFastWorktreeCache({
      cacheDir: fastWorktreeCacheDir(),
      git,
      ...(options?.fastWorktreePlatform ? { platform: options.fastWorktreePlatform } : {}),
      ...(options?.fastWorktreeCloneEntry ? { cloneEntry: options.fastWorktreeCloneEntry } : {}),
      enabled: false,
    });
  const now = options?.now ?? (() => new Date());
  const environmentHooks = options?.environmentHooks;
  const cleanupWaitMs = options?.cleanupWaitMs ?? WORKTREE_CLEANUP_WAIT_MS;
  const folderTrust = options?.folderTrust;
  const ownerId = randomUUID();
  const log = createServiceLogger("worktree-readiness");
  const readinessLocks = new Map<string, Promise<unknown>>();

  async function withReadinessLock<T>(path: string, action: () => Promise<T>): Promise<T> {
    const prior = readinessLocks.get(path) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(action);
    readinessLocks.set(path, next);
    try { return await next; }
    finally { if (readinessLocks.get(path) === next) readinessLocks.delete(path); }
  }


  function readiness(phase: GitWorktreeReadiness["phase"], reason: GitWorktreeReadiness["reason"], previous?: GitWorktreeReadiness): GitWorktreeReadiness {
    return { ...(previous ?? { version: 1 as const, generation: randomUUID(), ownerId }), phase, reason, updatedAt: now().toISOString() };
  }

  async function locateReadiness(request: GitWorktreeReadinessRequest): Promise<{ repo: RepoContext; metadata: GitWorktreeMetadata } | null> {
    // Remote identities never adopt a local metadata file by matching its path.
    if (request.workspaceIdentity?.trim()) return null;
    const path = resolve(request.workspacePath);
    const taskId = basename(path);
    const repoHash = basename(dirname(path));
    if (!TASK_ID_PATTERN.test(taskId) || !/^[a-f0-9]{16}$/.test(repoHash)) return null;
    const metadata = await readMetadata(join(managedRoot(), repoHash), taskId);
    if (!metadata) {
      if (await pathExists(metadataPath(join(managedRoot(), repoHash), taskId)) || dirname(path) === join(await realpathOrSelf(managedRoot()), repoHash)) {
        throw new GitWorktreeRequestError("The worktree metadata is unreadable. Submitted input remains held.");
      }
      return null;
    }
    if (resolve(metadata.worktreePath) !== path || metadata.taskId !== taskId) throw new GitWorktreeRequestError("The worktree metadata no longer identifies this workspace. Submitted input remains held.");
    const repo = await resolveRepo(metadata.parentRepoRoot);
    if (repo.repoHash !== repoHash) throw new GitWorktreeRequestError("The worktree's parent repository changed.");
    if (metadata.readiness !== undefined) metadata.readiness = gitWorktreeReadinessSchema.parse(metadata.readiness);
    return { repo, metadata };
  }

  async function currentEnvironment(metadata: GitWorktreeMetadata): Promise<ProjectEnvironmentState | undefined> {
    return environmentHooks?.getProjectEnvironment?.(parentProjectRef(metadata));
  }

  async function checkoutMatches(repo: RepoContext, metadata: GitWorktreeMetadata): Promise<boolean> {
    const info = await lstat(metadata.worktreePath);
    if (!info.isDirectory() || await realpath(metadata.worktreePath) !== resolve(metadata.worktreePath)) return false;
    const entries = await listRegistered(repo.repoRoot);
    if (!entries.some((entry) => entry.path === metadata.worktreePath && entry.branch === metadata.branch && !entry.locked)) return false;
    const common = await run(metadata.worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const branch = await run(metadata.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    return common.exitCode === 0 && branch.exitCode === 0 && await realpathOrSelf(common.stdout.trim()) === repo.commonDir && branch.stdout.trim() === metadata.branch;
  }

  async function settleReadiness(repo: RepoContext, metadata: GitWorktreeMetadata, wait = false): Promise<GitWorktreeReadiness | null> {
    let state = metadata.readiness;
    if (!state) return null; // Historical metadata does not imply a completed setup.
    const observed = state;
    let recoveryVerified = true;
    try { await requireVerifiedRecovery(repo, metadata); } catch { recoveryVerified = false; }
    if (recoveryVerified && state.reason === "metadata-invalid" && state.runId) state = readiness("setup", "running", state);
    if (!recoveryVerified) {
      state = readiness("blocked", "metadata-invalid", state);
    } else if (!(await pathExists(metadata.worktreePath))) {
      state = readiness("missing-checkout", "checkout-missing", state);
    } else if (!(await checkoutMatches(repo, metadata))) {
      state = readiness("blocked", "metadata-invalid", state);
    } else if (state.phase === "setup" && !state.runId) {
      state = readiness("interrupted", "setup-interrupted", { ...state, generation: randomUUID(), ownerId });
    } else if (state.phase === "setup" && state.runId) {
      const run = await environmentHooks?.waitForRun(state.runId, wait ? 30_000 : 0);
      const latest = await readMetadata(repo.bucket, metadata.taskId);
      if (!latest?.readiness || latest.readiness.generation !== state.generation || latest.readiness.ownerId !== state.ownerId || latest.readiness.runId !== state.runId) {
        return latest?.readiness ?? null;
      }
      if (!run) state = readiness("interrupted", "setup-interrupted", { ...state, generation: randomUUID(), ownerId });
      else if (run.status !== "running") {
        const environment = await currentEnvironment(metadata);
        const unchanged = !environment || (environment.file.status === "ok" && environment.trust === "trusted" && environment.folderTrusted !== false && environment.file.contentHash === state.setupContentHash);
        state = readiness(run.status === "succeeded" && unchanged ? "ready" : "blocked", !unchanged ? "untrusted" : run.status === "succeeded" ? "complete" : run.status === "cancelled" ? "setup-cancelled" : "setup-failed", state);
      }
    } else if ((state.phase === "creating" || state.phase === "copying") && state.ownerId !== ownerId) {
      state = readiness("interrupted", "setup-interrupted", { ...state, generation: randomUUID(), ownerId });
    }
    if (state.phase === "ready" && state.setupContentHash) {
      const environment = await currentEnvironment(metadata);
      if (environment && (environment.file.status !== "ok" || (environment.file.definition.setup && (environment.trust !== "trusted" || environment.folderTrusted === false || environment.file.contentHash !== state.setupContentHash)))) state = readiness("blocked", "untrusted", state);
    }
    if (state.phase === "ready") {
      const head = (await run(metadata.worktreePath, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
      const branch = (await run(metadata.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
      const dirty = await run(metadata.worktreePath, ["status", "--porcelain", "-z"]);
      if (/^[a-f0-9]{40,64}$/.test(head)) state = { ...state, checkoutHead: head, checkoutDirty: branch !== metadata.branch || dirty.exitCode !== 0 || Boolean(dirty.stdout) };
      else state = readiness("blocked", "checkout-missing", state);
    }
    const latest = await readMetadata(repo.bucket, metadata.taskId);
    if (!latest?.readiness || latest.readiness.generation !== observed.generation || latest.readiness.ownerId !== observed.ownerId || latest.readiness.runId !== observed.runId) return latest?.readiness ?? null;
    metadata.readiness = state;
    await writeMetadata(repo.bucket, metadata);
    return state;
  }

  async function initializeReadiness(repo: RepoContext, metadata: GitWorktreeMetadata): Promise<GitWorktreeEnvironmentSetup | undefined> {
    await requireVerifiedRecovery(repo, metadata);
    let state = metadata.readiness!;
    if (state.copyIncludedFiles) {
      const included = await copyIncludedFiles(repo.repoRoot, metadata.worktreePath, true);
      if (included.skippedIncludes.length > 0) {
        metadata.readiness = readiness("blocked", "copy-failed", state);
        await writeMetadata(repo.bucket, metadata);
        return undefined;
      }
    }
    let environment: ProjectEnvironmentState | undefined;
    try { environment = await currentEnvironment(metadata); }
    catch {
      metadata.readiness = readiness("blocked", "invalid", state);
      await writeMetadata(repo.bucket, metadata);
      return { status: "error", message: "The current project environment could not be verified." };
    }
    state = { ...state };
    delete state.setupContentHash;
    delete state.runId;
    if (environment?.file.status === "ok") state = { ...state, setupContentHash: environment.file.contentHash };
    // Keep a recoverable pre-start phase until the environment owner returns a waitable run.
    metadata.readiness = readiness("copying", "copying", state);
    await writeMetadata(repo.bucket, metadata);
    const setup = environment?.file.status === "ok" && !environment.file.definition.setup ? { status: "not-configured" as const } : await startEnvironmentSetup(metadata);
    if (setup?.status === "started") {
      metadata.readiness = { ...readiness("setup", "running", metadata.readiness), runId: setup.run.runId };
    } else {
      const ready = !setup || setup.status === "not-configured";
      metadata.readiness = readiness(ready ? "ready" : "blocked", ready ? "not-configured" : setup.status === "untrusted" ? "untrusted" : setup.status === "invalid" ? "invalid" : "setup-failed", metadata.readiness);
    }
    await writeMetadata(repo.bucket, metadata);
    // Execution/output stay with the environment owner. Only the current generation can settle.
    if (setup?.status === "started") {
      void environmentHooks?.waitForRun(setup.run.runId).then(() => withReadinessLock(metadata.worktreePath, async () => {
        const latest = await readMetadata(repo.bucket, metadata.taskId);
        if (!latest || latest.readiness?.generation !== metadata.readiness?.generation || latest.readiness?.ownerId !== ownerId) return;
        await settleReadiness(repo, latest);
      })).catch(() => log.warn(undefined, "Worktree setup readiness could not be settled"));
    } else await settleReadiness(repo, metadata);
    return setup;
  }

  async function getReadiness(request: GitWorktreeReadinessRequest, wait = false): Promise<GitWorktreeReadiness | null> {
    if (wait) {
      const located = await locateReadiness(request);
      const runId = located?.metadata.readiness?.phase === "setup" ? located.metadata.readiness.runId : undefined;
      if (runId) await environmentHooks?.waitForRun(runId, 30_000);
    }
    return withReadinessLock(resolve(request.workspacePath), async () => {
      const located = await locateReadiness(request);
      if (!located) return null;
      return settleReadiness(located.repo, located.metadata);
    });
  }

  async function requireReadiness(request: GitWorktreeRetrySetupRequest) {
    const located = await locateReadiness(request);
    if (!located?.metadata.readiness) throw new GitWorktreeRequestError("This is not a managed worktree with setup readiness.");
    await requireVerifiedRecovery(located.repo, located.metadata);
    if (located.metadata.readiness.generation !== request.expectedGeneration) throw new GitWorktreeRequestError("Worktree setup changed. Refresh before trying again.");
    if (located.metadata.readiness.runId) {
      const run = located.metadata.readiness.runId ? await environmentHooks?.waitForRun(located.metadata.readiness.runId, 0) : null;
      if (run?.status === "running") throw new GitWorktreeRequestError("Worktree setup is still running on its owning Host.");
    }
    return located;
  }

  async function retrySetup(request: GitWorktreeRetrySetupRequest): Promise<GitWorktreeReadiness> {
    return withReadinessLock(resolve(request.workspacePath), async () => {
      const { repo, metadata } = await requireReadiness(request);
      if (!(await pathExists(metadata.worktreePath))) throw new GitWorktreeRequestError("The checkout is missing. Repair it explicitly before retrying setup.");
      if (!(await checkoutMatches(repo, metadata))) throw new GitWorktreeRequestError("The checkout no longer matches this managed workspace. Nothing was changed.");
      const environment = await currentEnvironment(metadata);
      if (environment && (environment.file.status === "invalid" || (environment.file.status === "ok" && environment.file.definition.setup && (environment.trust !== "trusted" || environment.folderTrusted === false)))) {
        throw new GitWorktreeRequestError("Review and enable the exact current environment file before retrying setup.");
      }
      if (metadata.readiness?.reason === "carry-failed") throw new GitWorktreeRequestError("The carried changes need explicit recovery before setup can retry.");
      metadata.readiness = readiness("copying", "copying", { ...metadata.readiness!, generation: randomUUID(), ownerId });
      delete metadata.readiness.runId;
      await writeMetadata(repo.bucket, metadata);
      await initializeReadiness(repo, metadata);
      return metadata.readiness!;
    });
  }

  async function repairCheckout(request: GitWorktreeRepairRequest): Promise<GitWorktreeReadiness> {
    return withReadinessLock(resolve(request.workspacePath), async () => {
      if (request.confirmCommittedFilesOnly !== true) throw new GitWorktreeRequestError("Confirm that repair can restore committed files only.");
      const { repo, metadata } = await requireReadiness(request);
      await assertPathNotParked(metadata.worktreePath);
      if (await pathExists(metadata.worktreePath)) throw new GitWorktreeRequestError("The checkout path is occupied. Nothing was changed.");
      const state = metadata.readiness!;
      if (!state.checkoutHead || state.checkoutDirty !== false || metadata.carriedChanges) throw new GitWorktreeRequestError("This checkout has no verified clean recovery point. Recover its uncommitted work separately.");
      const head = await resolveCommit(repo.repoRoot, `refs/heads/${metadata.branch}`);
      if (head !== state.checkoutHead) throw new GitWorktreeRequestError("The surviving branch moved. Repair will not choose another head.");
      const entries = await listRegistered(repo.repoRoot);
      if (entries.some((entry) => entry.branch === metadata.branch && entry.path !== metadata.worktreePath)) throw new GitWorktreeRequestError("The branch is checked out elsewhere. Nothing was changed.");
      if (entries.some((entry) => entry.path === metadata.worktreePath && (entry.branch !== metadata.branch || entry.locked))) throw new GitWorktreeRequestError("The original checkout registration changed. Nothing was changed.");
      metadata.readiness = readiness("creating", "creating", { ...state, generation: randomUUID(), ownerId });
      delete metadata.readiness.runId;
      await writeMetadata(repo.bucket, metadata);
      try {
        await mkdir(metadata.worktreePath); // Exclusive reservation: never adopt an occupied path.
        await runOk(repo.repoRoot, ["worktree", "add", "--force", "--", metadata.worktreePath, metadata.branch], "Could not repair the missing checkout", LONG_GIT_TIMEOUT_MS);
      } catch (error) {
        metadata.readiness = readiness("blocked", "checkout-missing", metadata.readiness);
        await writeMetadata(repo.bucket, metadata);
        throw error;
      }
      await inheritFolderTrust(metadata);
      await initializeReadiness(repo, metadata);
      return metadata.readiness!;
    });
  }

  const parkingAdmissions = new Set<string>();
  const parkingAdmission = options?.parkingAdmission ?? createWorktreeParkingAdmission();
  async function requireParkingIdle(target: GitRepositoryRequest): Promise<void> {
    if (!options?.parkingActivity) throw new GitWorktreeRequestError("The owning Host cannot establish checkout activity. Saving or recovery is refused.");
    const activity = await options.parkingActivity(target);
    if (activity.busy) throw new GitWorktreeRequestError(activity.reason || "The checkout is busy. Finish its work before saving or recovering a copy.");
  }
  /**
   * Ordinary Host reads (Git status polling from the open Review pane) hold short use permits on the
   * repository. Exclusive admission waits a bounded time for those to settle instead of refusing on a
   * coincident read; a permit still held after the bound refuses as before (specs/worktrees.md).
   */
  async function acquireExclusiveSettled(target: GitRepositoryRequest, repositoryPath: string | undefined) {
    const deadline = Date.now() + PARKING_ADMISSION_SETTLE_MS;
    for (;;) {
      const last = Date.now() >= deadline;
      try { return parkingAdmission.acquireExclusive(target, repositoryPath, last); }
      catch (error) { if (last) throw error; }
      await new Promise<void>((done) => setTimeout(done, 25));
    }
  }
  async function withParkingAdmission<T>(repo: RepoContext, target: GitRepositoryRequest, operation: () => Promise<T>, repositoryWide = false): Promise<T> {
    if (parkingAdmissions.has(repo.commonDir)) throw new GitWorktreeRequestError("Another recovery-copy operation is already in progress for this repository.");
    parkingAdmissions.add(repo.commonDir);
    let permit: ReturnType<typeof parkingAdmission.acquireExclusive>;
    try { permit = await acquireExclusiveSettled(target, repositoryWide ? repo.repoRoot : undefined); }
    catch (error) { parkingAdmissions.delete(repo.commonDir); throw error; }
    try { return await permit.run(async () => { await requireParkingIdle(target); return await operation(); }); }
    finally { parkingAdmissions.delete(repo.commonDir); permit.release(); }
  }
  function parkingDirectory(repo: RepoContext, id: string): string { return join(repo.bucket, ".parking", id); }
  async function requireVerifiedRecovery(repo: RepoContext, metadata: GitWorktreeMetadata): Promise<void> {
    const id = metadata.readiness?.recoveryId;
    if (!id) return;
    const directory = parkingDirectory(repo, id);
    const record = /^[a-f0-9-]{36}$/.test(id) ? await readParkingRecoveryRecord(directory) : null;
    if (!record || record.recoveryId !== id || record.taskId !== metadata.taskId || record.phase !== "verified" || !record.setupAdmitted || record.targetPath !== metadata.worktreePath || record.branch !== metadata.branch) {
      throw new GitWorktreeRequestError("This recovery checkout has not completed verification. Its data remains held; verify recovery before setup or repair.");
    }
  }
  async function assertParkingDirectory(repo: RepoContext, directory: string): Promise<void> {
    for (const path of [join(repo.bucket, ".parking"), directory]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new GitWorktreeRequestError("Recovery refused an unsafe capture directory.");
    }
  }

  async function readPreferences(project?: { workspacePath: string; workspaceIdentity?: string }): Promise<ResolvedWorktreePreferences> {
    const stored: Partial<ResolvedWorktreePreferences> = options?.preferences
      ? await options.preferences(project).catch(() => ({}))
      : {};
    const prefix = stored.branchPrefix?.trim();
    const days = stored.autoCleanupAfterDays;
    const naming = worktreeBranchNamingSettingSchema.safeParse(stored.branchNaming);
    return {
      branchPrefix: prefix && validateWorktreeBranchPrefix(prefix) === null ? prefix : DEFAULT_WORKTREE_BRANCH_PREFIX,
      branchNaming: naming.success ? naming.data : { mode: "prefix" },
      rootDirectory: stored.rootDirectory?.trim() || null,
      fetchBeforeCreate: stored.fetchBeforeCreate === true,
      fastWorktreeCheckout: stored.fastWorktreeCheckout === true,
      submoduleInit: stored.submoduleInit === "recursive" || stored.submoduleInit === "top-level" ? stored.submoduleInit : "skip",
      baseRef: stored.baseRef === "remote-default" ? "remote-default" : "head",
      sparsePaths:
        Array.isArray(stored.sparsePaths) && validateWorktreeSparsePaths(stored.sparsePaths) === null
          ? stored.sparsePaths
          : [],
      autoCleanup: stored.autoCleanup === true,
      finishWorktreeTasks: stored.finishWorktreeTasks === true,
      archivedCleanupDays: stored.archivedCleanupDays ?? null,
      keepLimit: stored.keepLimit ?? null,
      reviewDelivery: stored.reviewDelivery ?? "dialog",
      reviewModel: stored.reviewModel ?? null,
      agentWorktreeTools: stored.agentWorktreeTools === true,
      autoCleanupAfterDays:
        typeof days === "number" && Number.isInteger(days) && days >= 1 ? days : DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS,
    };
  }

  async function inheritFolderTrust(metadata: GitWorktreeMetadata): Promise<GitWorktreeFolderTrust | undefined> {
    if (!folderTrust) return undefined;
    try {
      const { inherited } = await folderTrust.inheritWorktreeTrust({
        parent: parentProjectRef(metadata),
        worktreePath: metadata.worktreePath,
      });
      return { status: inherited ? "inherited" : "not-inherited" };
    } catch (error) {
      return { status: "error", message: errorMessage(error) };
    }
  }

  async function startEnvironmentSetup(metadata: GitWorktreeMetadata): Promise<GitWorktreeEnvironmentSetup | undefined> {
    if (!environmentHooks || metadata.createdBy !== "user") return undefined;
    try {
      // Starts the script and returns; creation never waits for setup to finish.
      return await environmentHooks.runWorktreeSetup({
        project: parentProjectRef(metadata),
        worktreePath: metadata.worktreePath,
      });
    } catch (error) {
      return { status: "error", message: errorMessage(error) };
    }
  }

  async function runEnvironmentCleanup(
    metadata: GitWorktreeMetadata | null,
    worktreePath: string,
  ): Promise<GitWorktreeEnvironmentCleanup | undefined> {
    if (!environmentHooks || !metadata) return undefined;
    let started: WorktreeEnvironmentResult;
    try {
      started = await environmentHooks.runWorktreeCleanup({ project: parentProjectRef(metadata), worktreePath });
    } catch (error) {
      return { status: "error", message: `Cleanup could not start: ${errorMessage(error)}. Removal continued.` };
    }
    switch (started.status) {
      case "not-configured":
        return { status: "not-configured", message: "The project environment has no cleanup script." };
      case "untrusted":
        return { status: "untrusted", message: "Cleanup was skipped because this project's environment is not enabled." };
      case "invalid":
        return {
          status: "invalid",
          message: `Cleanup was skipped because the environment file has problems: ${started.issues[0] ?? "invalid file"}.`,
        };
      case "started": {
        const runId = started.run.runId;
        try {
          return describeCleanupRun(await environmentHooks.waitForRun(runId, cleanupWaitMs), runId);
        } catch (error) {
          return { status: "error", message: `Waiting for cleanup failed: ${errorMessage(error)}.`, runId };
        }
      }
    }
  }

  async function run(
    cwd: string,
    args: string[],
    extra?: { timeoutMs?: number; maxOutputBytes?: number },
  ): Promise<GitCommandExecutionResult> {
    // The user's worktree operation: reads at `read`, changes at `user-action` (specs/git-hardening.md).
    return await git.run({ cwd, args, ...userInitiatedTrust(args), ...extra });
  }

  async function runOk(cwd: string, args: string[], label: string, timeoutMs?: number): Promise<string> {
    const result = await run(cwd, args, timeoutMs ? { timeoutMs } : undefined);
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(`${label}: ${describeGitFailure(result)}`);
    }
    return result.stdout;
  }

  /** WORKFLOW_WORKTREE_GIT_CONFIG plus `hook.<name>.enabled=false` for each config-defined hook. */
  async function workflowGitHardening(repoRoot: string): Promise<string[]> {
    const listed = await run(repoRoot, ["config", "--null", "--get-regexp", "^hook\\..*\\.command$"], { maxOutputBytes: 256 * 1024 });
    // A cut-off listing could hide a hook: refuse instead of running it. Checked first: the runner
    // stops Git at the limit, so the exit status of a cut-off listing depends on timing.
    if (listed.outputTruncated) throw new GitWorktreeRequestError("The repository's hook settings are too large to check, so no workflow worktree was created.");
    // Exit code 1 means no such keys.
    if ((listed.exitCode !== 0 && listed.exitCode !== 1) || listed.timedOut) {
      throw new GitWorktreeRequestError(`Could not read the hook settings: ${describeGitFailure(listed)}`);
    }
    const names = parseConfiguredHookNames(listed.stdout);
    return [...WORKFLOW_WORKTREE_GIT_CONFIG, ...names.flatMap((name) => ["-c", `hook.${name}.enabled=false`])];
  }

  async function resolveRepo(workspacePath: string): Promise<RepoContext> {
    const top = await run(workspacePath, ["rev-parse", "--show-toplevel"]);
    if (top.exitCode !== 0) {
      throw new GitWorktreeRequestError("This folder is not inside a Git repository.");
    }
    const repoRoot = await realpathOrSelf(top.stdout.trim());
    const common = await runOk(
      repoRoot,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      "Could not locate the Git directory",
    );
    const commonDir = await realpathOrSelf(common.trim());
    const repoHash = createHash("sha256").update(commonDir).digest("hex").slice(0, 16);
    const root = managedRoot();
    await mkdir(root, { recursive: true });
    const bucket = join(await realpathOrSelf(root), repoHash);
    return { repoRoot, commonDir, repoHash, bucket };
  }

  /** The bucket of the chosen Worktrees folder, or null when none is chosen. Never creates it. */
  async function chosenBucket(repo: RepoContext, rootDirectory: string | null): Promise<string | null> {
    if (!rootDirectory || !isAbsolute(rootDirectory)) return null;
    const bucket = join(await realpathOrSelf(rootDirectory), repo.repoHash);
    return bucket === repo.bucket ? null : bucket;
  }

  /** Where new worktrees go; refuses a folder inside the repository or its Git directory. */
  async function targetBucket(repo: RepoContext, rootDirectory: string | null): Promise<string> {
    if (!rootDirectory) return repo.bucket;
    if (!isAbsolute(rootDirectory)) {
      throw new GitWorktreeRequestError("The worktrees folder in Settings → Git must be an absolute path.");
    }
    const root = await realpathOrSelf(rootDirectory);
    for (const protectedPath of [repo.repoRoot, repo.commonDir]) {
      if (root === protectedPath || isInside(protectedPath, root)) {
        throw new GitWorktreeRequestError(
          "The worktrees folder in Settings → Git is inside this repository. Choose a folder outside it.",
        );
      }
    }
    await mkdir(root, { recursive: true });
    return join(await realpathOrSelf(root), repo.repoHash);
  }

  /** The SSH connection's Worktree folder when usable: absolute, outside the project; else null (row 1919). */
  async function connectionRootDirectory(repo: RepoContext, request: GitWorktreeCreateRequest): Promise<string | null> {
    const folder = normalizeSshWorktreeFolder(request.worktreesFolderOverride);
    if (!folder) return null;
    const real = await realpathOrSelf(folder);
    for (const protectedPath of [repo.repoRoot, repo.commonDir]) {
      if (real === protectedPath || isInside(protectedPath, real) || isInside(real, protectedPath)) return null;
    }
    return folder;
  }

  /** Managed: directly in the default bucket, or recorded there with the same real path (specs/worktrees.md). */
  async function managedMetadata(
    repo: RepoContext,
    path: string,
  ): Promise<{ managed: boolean; metadata: GitWorktreeMetadata | null }> {
    const name = basename(path);
    if (isManagedPath(repo.bucket, path)) return { managed: true, metadata: await readMetadata(repo.bucket, name) };
    if (!TASK_ID_PATTERN.test(name) || basename(dirname(path)) !== repo.repoHash) {
      return { managed: false, metadata: null };
    }
    const metadata = await readMetadata(repo.bucket, name);
    if (!metadata || (await realpathOrSelf(metadata.worktreePath)) !== path) return { managed: false, metadata: null };
    return { managed: true, metadata };
  }

  async function fetchBeforeCreate(repo: RepoContext, baseRef: string): Promise<GitWorktreeFetchResult> {
    const remotes = (await run(repo.repoRoot, ["remote"])).stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    let remote: string | null = null;
    const slash = baseRef.indexOf("/");
    if (slash > 0 && remotes.includes(baseRef.slice(0, slash))) remote = baseRef.slice(0, slash);
    if (!remote) {
      const branch = (await run(repo.repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
      if (branch) {
        const configured = (await run(repo.repoRoot, ["config", "--get", `branch.${branch}.remote`])).stdout.trim();
        if (configured && remotes.includes(configured)) remote = configured;
      }
    }
    if (!remote) {
      return {
        status: "skipped",
        message: "Nothing to fetch: the base is not a remote branch and the current branch has no upstream.",
      };
    }
    const fetched = await git.run({
      cwd: repo.repoRoot,
      args: ["fetch", "--no-tags", "--quiet", "--", remote],
      trust: "user-action",
      timeoutMs: FETCH_TIMEOUT_MS,
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
    if (fetched.exitCode === 0 && !fetched.timedOut) return { status: "fetched", remote, message: `Fetched ${remote}.` };
    return {
      status: "failed",
      remote,
      message: `Could not fetch ${remote}; the worktree was created from the local state. ${describeGitFailure(fetched)}`,
    };
  }

  async function listRegistered(repoRoot: string): Promise<ParsedWorktree[]> {
    const stdout = await runOk(repoRoot, ["worktree", "list", "--porcelain", "-z"], "Could not list worktrees");
    const parsed = parseWorktreePorcelain(stdout);
    return await Promise.all(
      parsed.map(async (entry) => ({ ...entry, path: await realpathOrSelf(entry.path) })),
    );
  }

  function metadataPath(bucket: string, taskId: string): string {
    return join(bucket, META_DIR, `${taskId}.json`);
  }

  async function readMetadata(bucket: string, taskId: string): Promise<GitWorktreeMetadata | null> {
    try {
      const parsed = JSON.parse(await readFile(metadataPath(bucket, taskId), "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object") return null;
      const record = parsed as Partial<GitWorktreeMetadata>;
      if (record.version !== 1 || typeof record.worktreePath !== "string" || typeof record.branch !== "string") {
        return null;
      }
      return record as GitWorktreeMetadata;
    } catch {
      return null;
    }
  }

  async function writeMetadata(bucket: string, metadata: GitWorktreeMetadata): Promise<void> {
    const target = metadataPath(bucket, metadata.taskId);
    await mkdir(dirname(target), { recursive: true });
    const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temp, `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temp, target);
  }

  async function removeMetadata(bucket: string, taskId: string): Promise<void> {
    await rm(metadataPath(bucket, taskId), { force: true });
  }

  function isManagedPath(bucket: string, path: string): boolean {
    return isInside(bucket, path) && dirname(path) === bucket && basename(path) !== META_DIR;
  }

  async function countDirtyEntries(path: string): Promise<number> {
    const status = await runOk(
      path,
      ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
      "Could not read worktree status",
    );
    return countPorcelainEntries(status);
  }

  async function countWorktreeLocalEntries(path: string): Promise<number> {
    const status = await runOk(
      path,
      ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching"],
      "Could not read worktree status",
    );
    return countPorcelainEntries(status);
  }

  async function resolveCommit(repoRoot: string, ref: string): Promise<string> {
    const trimmed = ref.trim();
    if (!trimmed || trimmed.startsWith("-") || ["\0", "\r", "\n"].some((c) => trimmed.includes(c))) {
      throw new GitWorktreeRequestError(`"${ref}" is not a valid base reference.`);
    }
    const result = await run(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${trimmed}^{commit}`]);
    const commit = result.stdout.trim();
    if (result.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) {
      throw new GitWorktreeRequestError(`The base reference "${trimmed}" does not name a commit.`);
    }
    return commit;
  }

  /**
   * Model-chosen branch name (row 3041). Never blocks creation and never guesses: the reply must be exactly
   * one valid, unused branch name, otherwise the static-prefix branch is used and the outcome says why.
   */
  async function generateBranchName(
    repoRoot: string,
    request: GitWorktreeCreateRequest,
    preferences: ResolvedWorktreePreferences,
  ): Promise<{ branch: string | null; outcome: GitWorktreeBranchNamingOutcome }> {
    const mode = preferences.branchNaming.mode as "semantic" | "custom";
    const fallback = (message: string) => ({ branch: null, outcome: { mode, source: "fallback" as const, message } });
    if (!options?.branchNameGenerator) return fallback("No model is available on this Host, so the default branch name was used.");
    const prompt = buildWorktreeBranchNamePrompt({
      title: request.title ?? "",
      mode,
      instructions: preferences.branchNaming.instructions,
      staticPrefix: preferences.branchPrefix,
    });
    let reply: string;
    try {
      const timeoutMs = options.branchNameTimeoutMs ?? 20_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        reply = await Promise.race([
          options.branchNameGenerator({
            workspacePath: request.workspacePath,
            ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
            prompt,
          }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (error) {
      return fallback(`The model could not name the branch (${errorMessage(error)}), so the default branch name was used.`);
    }
    const name = parseGeneratedBranchName(reply);
    if (!name) return fallback("The model's reply was not a usable branch name, so the default branch name was used.");
    const valid = await run(repoRoot, ["check-ref-format", "--branch", name]);
    if (valid.exitCode !== 0) return fallback(`Git does not accept the branch name ${name}, so the default branch name was used.`);
    const exists = await run(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
    if (exists.exitCode === 0) return fallback(`The branch ${name} already exists, so the default branch name was used.`);
    return { branch: name, outcome: { mode, source: "generated" } };
  }

  async function chooseBranch(repoRoot: string, prefix: string, slug: string, taskId: string): Promise<string> {
    const suffix = taskId.slice(-6).toLowerCase().replace(/[^a-z0-9]/g, "") || randomBytes(3).toString("hex");
    const candidates = [
      `${prefix}${slug}`,
      `${prefix}${slug}-${suffix}`,
      `${prefix}${slug}-${randomBytes(3).toString("hex")}`,
    ];
    for (const candidate of candidates) {
      const valid = await run(repoRoot, ["check-ref-format", "--branch", candidate]);
      if (valid.exitCode !== 0) continue;
      const exists = await run(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
      if (exists.exitCode !== 0) return candidate;
    }
    throw new GitWorktreeRequestError("Could not choose an unused branch name for the worktree.");
  }

  /**
   * `.worktreeinclude` (specs/worktrees.md): copies only the Git-ignored, regular files that match.
   * `skippedIncludes` are failures that block readiness; `includeNotices` are entries left alone by
   * rule (a symlink, a file Git does not ignore, a destination that already exists) and do not.
   */
  async function copyIncludedFiles(
    repoRoot: string,
    worktreePath: string,
    retry = false,
  ): Promise<Pick<GitWorktreeCreateResult, "copiedFiles" | "skippedIncludes" | "includeNotices">> {
    const copiedFiles: string[] = [];
    const skippedIncludes: Array<{ entry: string; reason: string }> = [];
    const includeNotices: Array<{ entry: string; reason: string }> = [];
    let content: string;
    try {
      content = await readFile(join(repoRoot, WORKTREE_INCLUDE_FILE), "utf8");
    } catch {
      if (await pathExists(join(repoRoot, WORKTREE_INCLUDE_FILE))) {
        skippedIncludes.push({ entry: WORKTREE_INCLUDE_FILE, reason: "The worktree include file could not be read." });
      }
      return { copiedFiles, skippedIncludes, includeNotices };
    }
    for (const entry of parseWorktreeInclude(content)) {
      const invalid = validateWorktreeIncludeEntry(entry);
      if (invalid) {
        skippedIncludes.push({ entry, reason: invalid });
        continue;
      }
      // `--others` lists untracked files (ignored ones included); tracked files already come from Git.
      const listed = await run(repoRoot, ["ls-files", "--others", "-z", "--", `:(glob)${entry}`], {
        maxOutputBytes: 1024 * 1024,
      });
      // The ignored subset: only these are copied.
      const ignoredListed = await run(
        repoRoot,
        ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", `:(glob)${entry}`],
        { maxOutputBytes: 1024 * 1024 },
      );
      if (listed.exitCode !== 0 || listed.outputTruncated || ignoredListed.exitCode !== 0 || ignoredListed.outputTruncated) {
        const failed = listed.exitCode !== 0 ? listed : ignoredListed;
        skippedIncludes.push({
          entry,
          reason: listed.outputTruncated || ignoredListed.outputTruncated ? "matches too many files" : describeGitFailure(failed),
        });
        continue;
      }
      const ignored = new Set(ignoredListed.stdout.split("\0").filter(Boolean));
      const files = listed.stdout.split("\0").filter(Boolean);
      if (files.length === 0) {
        skippedIncludes.push({ entry, reason: "no untracked or ignored file matches" });
        continue;
      }
      for (const file of files) {
        if (!ignored.has(file)) {
          includeNotices.push({ entry: file, reason: "not ignored by Git, so it is not copied" });
          continue;
        }
        if (copiedFiles.length >= INCLUDE_MAX_FILES) {
          skippedIncludes.push({ entry: file, reason: `more than ${INCLUDE_MAX_FILES} files` });
          break;
        }
        const source = join(repoRoot, file);
        const target = join(worktreePath, file);
        try {
          const info = await lstat(source);
          if (info.isSymbolicLink()) {
            includeNotices.push({ entry: file, reason: "a symbolic link, so it is not copied" });
            continue;
          }
          if (!info.isFile()) {
            skippedIncludes.push({ entry: file, reason: "not a regular file" });
            continue;
          }
          if (info.size > INCLUDE_MAX_FILE_BYTES) {
            skippedIncludes.push({ entry: file, reason: "larger than 5 MiB" });
            continue;
          }
          const resolvedSource = await realpathOrSelf(source);
          if (!isInside(repoRoot, resolvedSource) || !isInside(worktreePath, resolve(target))) {
            skippedIncludes.push({ entry: file, reason: "outside the repository" });
            continue;
          }
          const realWorktree = await realpath(worktreePath);
          let existingParent = dirname(target);
          while (!(await pathExists(existingParent))) existingParent = dirname(existingParent);
          const realParent = await realpath(existingParent);
          if (realParent !== realWorktree && !isInside(realWorktree, realParent)) {
            skippedIncludes.push({ entry: file, reason: "The destination parent is outside the worktree." });
            continue;
          }
          await mkdir(dirname(target), { recursive: true });
          const destinationParent = await realpath(dirname(target));
          if (destinationParent !== realWorktree && !isInside(realWorktree, destinationParent)) {
            skippedIncludes.push({ entry: file, reason: "The destination parent is outside the worktree." });
            continue;
          }
          const existing = await lstat(target).catch(() => null);
          if (existing) {
            // Never overwritten. A retry counts an identical earlier copy as copied.
            if (retry && existing.isFile() && (await readFile(source)).equals(await readFile(target))) {
              copiedFiles.push(file);
              continue;
            }
            includeNotices.push({ entry: file, reason: "already exists in the worktree, so it is not overwritten" });
            continue;
          }
          await copyFile(source, target, fsConstants.COPYFILE_EXCL);
          copiedFiles.push(file);
        } catch (error) {
          skippedIncludes.push({ entry: file, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    return { copiedFiles, skippedIncludes, includeNotices };
  }

  async function findOperationInProgress(repoRoot: string): Promise<"merge" | "cherry-pick" | "rebase" | null> {
    const checks: Array<["merge" | "cherry-pick" | "rebase", string]> = [
      ["merge", "MERGE_HEAD"],
      ["cherry-pick", "CHERRY_PICK_HEAD"],
      ["cherry-pick", "sequencer"],
      ["rebase", "rebase-merge"],
      ["rebase", "rebase-apply"],
    ];
    for (const [operation, name] of checks) {
      const result = await run(repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", name]);
      if (result.exitCode === 0 && (await pathExists(result.stdout.trim()))) return operation;
    }
    return null;
  }

  async function listConflictedPaths(repoRoot: string): Promise<string[]> {
    const result = await run(repoRoot, ["diff", "--name-only", "--diff-filter=U", "-z"]);
    return result.stdout.split("\0").filter(Boolean);
  }

  async function findRegisteredWorktree(repo: RepoContext, worktreePath: string): Promise<ParsedWorktree | null> {
    const target = await realpathOrSelf(worktreePath);
    const registered = await listRegistered(repo.repoRoot);
    return registered.find((entry) => entry.path === target) ?? null;
  }

  async function gitPath(repoRoot: string, name: string): Promise<string> {
    return (await runOk(repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", name], "Could not read the Git directory")).trim();
  }

  /** A squash merge that stopped: SQUASH_MSG without MERGE_HEAD, with unmerged paths. */
  async function isSquashInProgress(repoRoot: string): Promise<boolean> {
    if (await findOperationInProgress(repoRoot)) return false;
    if (!(await pathExists(await gitPath(repoRoot, "SQUASH_MSG")))) return false;
    return (await listConflictedPaths(repoRoot)).length > 0;
  }

  /** `git merge --squash` and one commit (specs/worktrees.md "Squash"); optional cleanup of the worktree. */
  async function applySquash(
    repo: RepoContext,
    entry: ParsedWorktree,
    commits: string[],
    request: GitWorktreeApplyRequest,
  ): Promise<GitWorktreeApplyResult> {
    const branch = entry.branch!;
    const branchRef = `refs/heads/${branch}`;
    const custom = (request.squashMessage ?? "").trim();
    if (custom.length > 10_000) {
      return { status: "refused", message: "The commit message is too long (at most 10,000 characters).", appliedCommits: [], conflictedPaths: [] };
    }
    const subjects = (
      await runOk(repo.repoRoot, ["log", "--reverse", "--format=%s", `HEAD..${branchRef}`], "Could not list commits")
    )
      .split("\n")
      .filter(Boolean);
    const message =
      custom ||
      [`Squash worktree branch '${branch}'`, "", ...subjects.slice(0, 50).map((subject) => `- ${subject}`), ...(subjects.length > 50 ? [`- and ${subjects.length - 50} more`] : [])].join("\n");
    const merged = await run(repo.repoRoot, ["merge", "--squash", branchRef], { timeoutMs: LONG_GIT_TIMEOUT_MS });
    const conflictedPaths = await listConflictedPaths(repo.repoRoot);
    if (conflictedPaths.length > 0) {
      return {
        status: "conflict",
        message: `The squash merge stopped with conflicts in ${conflictedPaths.length} ${conflictedPaths.length === 1 ? "file" : "files"}. Resolve them and commit in the local checkout, or abort.`,
        appliedCommits: [],
        conflictedPaths,
        detail: describeGitFailure(merged),
      };
    }
    if (merged.exitCode !== 0) {
      return { status: "refused", message: "Git could not squash the worktree branch.", appliedCommits: [], conflictedPaths: [], detail: describeGitFailure(merged) };
    }
    const staged = await run(repo.repoRoot, ["diff", "--cached", "--quiet"]);
    if (staged.exitCode === 0) {
      await rm(await gitPath(repo.repoRoot, "SQUASH_MSG"), { force: true });
      return {
        status: "nothing-to-apply",
        message: `${branch} changes nothing that the local checkout does not already have.`,
        appliedCommits: [],
        conflictedPaths: [],
      };
    }
    const messageFile = await gitPath(repo.repoRoot, "ORVLET_SQUASH_MSG");
    await writeFile(messageFile, `${message}\n`, "utf8");
    const committed = await run(repo.repoRoot, ["commit", "--quiet", "-F", messageFile], { timeoutMs: LONG_GIT_TIMEOUT_MS });
    await rm(messageFile, { force: true });
    if (committed.exitCode !== 0) {
      return {
        status: "refused",
        message: "The changes are staged, but Git could not commit them. Commit them yourself, or abort with git reset --merge.",
        appliedCommits: [],
        conflictedPaths: [],
        detail: describeGitFailure(committed),
      };
    }
    const squashCommit = (await runOk(repo.repoRoot, ["rev-parse", "HEAD"], "Could not read the new commit")).trim();
    const result: GitWorktreeApplyResult = {
      status: "applied",
      message: `Squashed ${commits.length} ${commits.length === 1 ? "commit" : "commits"} from ${branch} into ${squashCommit.slice(0, 7)}.`,
      appliedCommits: commits,
      conflictedPaths: [],
      squashCommit,
    };
    if (request.removeAfterApply === true) result.cleanup = await removeSquashedWorktree(repo, entry, request);
    return result;
  }

  /** After a squash: keep the branch tip as a backup ref, remove the worktree, then its Orvlet branch. */
  async function removeSquashedWorktree(
    repo: RepoContext,
    entry: ParsedWorktree,
    request: GitWorktreeApplyRequest,
  ): Promise<NonNullable<GitWorktreeApplyResult["cleanup"]>> {
    const branch = entry.branch!;
    // Only the branch Orvlet created for this worktree (recorded in its metadata) is deleted.
    const managed = await managedMetadata(repo, entry.path);
    const ownBranch = managed?.metadata?.branch ?? (branch.startsWith(DEFAULT_WORKTREE_BRANCH_PREFIX) ? branch : null);
    const tip = (await runOk(repo.repoRoot, ["rev-parse", `refs/heads/${branch}`], "Could not read the branch")).trim();
    // Same name format as the other backup refs: kind and UTC time (refs/orvlet/backups/<kind>-<time>).
    const backupRef = gitBackupRefName(`squashed-${branch.replace(/[^A-Za-z0-9._-]+/g, "-")}`);
    const saved = await run(repo.repoRoot, ["update-ref", backupRef, tip, ""]);
    if (saved.exitCode !== 0) {
      return { removed: false, branchDeleted: false, backupRef: null, message: `Kept the worktree: could not save a backup ref (${describeGitFailure(saved)}).` };
    }
    const removed = await service.remove({
      workspacePath: request.workspacePath,
      worktreePath: entry.path,
    });
    if (!removed.removed) {
      return { removed: false, branchDeleted: false, backupRef, message: `Kept the worktree: ${removed.issue?.message ?? "it could not be removed"}.` };
    }
    if (ownBranch !== branch) {
      return { removed: true, branchDeleted: false, backupRef, message: `Removed the worktree. Kept branch ${branch} because Orvlet did not create it.` };
    }
    // The squash commit holds the changes, so Git does not see the branch as merged; the backup ref keeps its commits.
    const deleted = await run(repo.repoRoot, ["branch", "-D", "--", branch]);
    return deleted.exitCode === 0
      ? { removed: true, branchDeleted: true, backupRef, message: `Removed the worktree and branch ${branch}. Its commits are kept as ${backupRef}.` }
      : { removed: true, branchDeleted: false, backupRef, message: `Removed the worktree. Kept branch ${branch}: ${describeGitFailure(deleted)}` };
  }

  async function createManagedWorktree(request: GitWorktreeCreateRequest, deferSetup = false, allocation?: { path: string; branch: string }): Promise<GitWorktreeCreateResult> {
      const repo = await resolveRepo(request.workspacePath);
      const preferences = await readPreferences({
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity?.trim() ? { workspaceIdentity: request.workspaceIdentity.trim() } : {}),
      });
      const taskId = request.taskId?.trim() || `${now().getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
      if (!TASK_ID_PATTERN.test(taskId)) {
        throw new GitWorktreeRequestError("The task id may contain only letters, digits, '-' and '_'.");
      }
      const createdBy = request.createdBy ?? "user";
      const carry = request.carryUncommittedChanges === true;
      const requestedBase = request.baseRef?.trim();
      if (carry && requestedBase && requestedBase !== "HEAD") {
        throw new GitWorktreeRequestError("Uncommitted changes can only be brought to a worktree that starts at HEAD.");
      }
      const restoreTree = request.restoreTree?.trim();
      const retry = request.trajectoryRetry === true || Boolean(restoreTree);
      if (retry && (createdBy !== "user" || request.workspaceIdentity?.trim() || deferSetup ||
          request.copyIncludedFiles || request.sparseCheckout?.length || request.worktreesFolderOverride ||
          (!restoreTree && !carry) || await realpath(request.workspacePath) !== repo.repoRoot)) {
        throw new GitWorktreeRequestError("A retry requires a full local checkout at the repository root.");
      }
      const runRetry: WorktreeGitRunner = (cwd, args, extra) =>
        git.run({ cwd, args, ...extra, trust: "internal-write", env: { GIT_LFS_SKIP_SMUDGE: "1", ...extra?.env } });
      if (restoreTree && (carry || !requestedBase)) {
        throw new GitWorktreeRequestError("A Git checkpoint is restored into a worktree that starts at the checkpoint's own base, without carried changes.");
      }
      // "Start new worktrees from" (specs/worktrees.md, "Worktree settings"): only a user task
      // worktree without a named base, not a continuation, a carry, a recovery or a workflow.
      const settingApplies = createdBy === "user" && !retry && !carry && !deferSetup && !request.continuedFrom;
      let baseSelection: GitWorktreeBaseSelection;
      let baseRef: string;
      if (requestedBase) {
        baseRef = requestedBase;
        baseSelection = { source: "request", ref: requestedBase };
      } else if (settingApplies && preferences.baseRef === "remote-default") {
        const remoteDefault = await findRemoteDefaultBranch(repo.repoRoot);
        baseRef = remoteDefault ?? "HEAD";
        baseSelection = remoteDefault
          ? { source: "remote-default", ref: remoteDefault }
          : {
              source: "head",
              ref: "HEAD",
              message: "No remote default branch is known (refs/remotes/<remote>/HEAD), so the worktree starts at HEAD.",
            };
      } else {
        baseRef = "HEAD";
        baseSelection = { source: "head", ref: "HEAD" };
      }
      let explicitSparsePaths: string[] | undefined;
      if (request.sparseCheckout !== undefined) {
        if (!Array.isArray(request.sparseCheckout)) {
          throw new GitWorktreeRequestError("Sparse checkout paths must be a list of relative repository directories.");
        }
        const rawSparse = request.sparseCheckout.map((entry) => (typeof entry === "string" ? entry.trim().replace(/\/+$/u, "") : ""));
        const issue = validateWorktreeSparsePaths(rawSparse);
        if (issue) {
          throw new GitWorktreeRequestError(`Invalid sparse checkout path: ${issue}`);
        }
        explicitSparsePaths = [...new Set(rawSparse)];
        if (carry && explicitSparsePaths.length > 0 && !request.sparseCheckoutDisabled) {
          throw new GitWorktreeRequestError("Sparse checkout cannot be combined with carrying uncommitted changes.");
        }
      }
      const sparsePaths = request.sparseCheckoutDisabled
        ? []
        : explicitSparsePaths !== undefined
          ? explicitSparsePaths
          : settingApplies
            ? preferences.sparsePaths
            : [];
      const sparseSkipped: GitWorktreeSparseCheckoutResult | undefined =
        (preferences.sparsePaths.length > 0 || (explicitSparsePaths?.length ?? 0) > 0) && sparsePaths.length === 0 && createdBy === "user" && !deferSetup
          ? {
              status: "skipped",
              paths: [],
              message: carry
                ? "Sparse checkout is not used when uncommitted changes are brought over; the full checkout was created."
                : "Sparse checkout was not used for this worktree; the full checkout was created.",
            }
          : undefined;
      const bucket = allocation
        ? dirname(allocation.path)
        : await targetBucket(repo, await connectionRootDirectory(repo, request) ?? preferences.rootDirectory);
      const worktreePath = allocation?.path ?? join(bucket, taskId);
      if ((await pathExists(worktreePath)) || (await readMetadata(repo.bucket, taskId))) {
        throw new GitWorktreeRequestError(`A worktree directory for task ${taskId} already exists.`);
      }
      // Captured before anything is created, so a refusal leaves nothing behind.
      let captured: CapturedChanges | null = null;
      if (carry) {
        try {
          if (retry) await checkRetryCarry(runRetry, repo.repoRoot);
          captured = await captureUncommittedChanges(retry ? runRetry : run, repo.repoRoot, await findOperationInProgress(repo.repoRoot));
        } catch (error) {
          if (error instanceof WorktreeCarryRefusal || error instanceof WorktreeCheckpointRefusal) throw new GitWorktreeRequestError(error.message);
          throw error;
        }
      }
      let checkpointEnv: NodeJS.ProcessEnv = {};
      if (restoreTree) {
        try {
          checkpointEnv = await checkpointStoreEnv(runRetry, repo.repoRoot, request.restoreTreeStore?.trim() || undefined, options?.checkpointStoreRoot);
          await verifyCheckpointCommit(runRetry, repo.repoRoot, restoreTree, baseRef, checkpointEnv);
        } catch (error) {
          if (error instanceof WorktreeCheckpointRefusal) throw new GitWorktreeRequestError(error.message);
          throw error;
        }
      }
      const fetch =
        !deferSetup && preferences.fetchBeforeCreate && createdBy === "user" && !carry && !restoreTree
          ? await fetchBeforeCreate(repo, baseRef)
          : undefined;
      const baseCommit = await resolveCommit(repo.repoRoot, baseRef);
      let branchNaming: GitWorktreeBranchNamingOutcome | undefined;
      let branch = allocation?.branch;
      if (!branch && createdBy === "user" && !retry && !carry && !deferSetup && preferences.branchNaming.mode !== "prefix") {
        const generated = await generateBranchName(repo.repoRoot, request, preferences);
        branchNaming = generated.outcome;
        branch = generated.branch ?? undefined;
      }
      branch ??= await chooseBranch(
        repo.repoRoot,
        preferences.branchPrefix,
        toWorktreeBranchSlug(request.title),
        taskId,
      );
      await mkdir(bucket, { recursive: true });
      // A workflow worktree is created with nobody watching: the repository's post-checkout hook
      // and fsmonitor program must not run (specs/worktrees.md, "No repository code runs").
      const hardening = createdBy === "workflow" || retry || deferSetup ? await workflowGitHardening(repo.repoRoot) : [];
      const parentWorkspacePath = request.workspacePath;
      const metadata: GitWorktreeMetadata = {
        ...(request.creationOperationId ? { creationOperation: { id: request.creationOperationId, request: JSON.stringify(request) } } : {}),
        version: 1,
        taskId,
        worktreePath,
        branch,
        baseRef,
        baseCommit,
        parentRepoRoot: repo.repoRoot,
        parentWorkspacePath,
        parentProjectIdentity: request.workspaceIdentity?.trim() || parentWorkspacePath,
        createdAt: now().toISOString(),
        createdBy,
        ...(createdBy === "user" ? { readiness: { ...readiness("creating", "creating"), copyIncludedFiles: request.copyIncludedFiles === true, ...(deferSetup ? { recoveryId: taskId.slice("recovery-".length) } : {}) } } : {}),
        ...(carry ? { carriedChanges: true } : {}),
        ...(sparsePaths.length > 0 ? { sparsePaths } : {}),
        ...(request.continuedFrom ? { continuedFrom: sanitizeContinuedFrom(request.continuedFrom) } : {}),
        ...(request.permanent === true && createdBy === "user" ? { permanent: true } : {}),
      };
      if (metadata.readiness) await writeMetadata(repo.bucket, metadata);
      let checkoutMode: "fast-cache" | "git-worktree" | undefined;
      if (!preferences.fastWorktreeCheckout && apfsFastCache.isEnabled()) {
        await apfsFastCache.setEnabled(false);
      } else if (preferences.fastWorktreeCheckout && !apfsFastCache.isEnabled()) {
        await apfsFastCache.setEnabled(true);
      }
      try {
        if (retry) {
          const checkout = await runRetry(repo.repoRoot, [...hardening, "worktree", "add", "-b", branch, "--", worktreePath, baseCommit], {
            timeoutMs: LONG_GIT_TIMEOUT_MS,
            env: { GIT_CONFIG_GLOBAL: getGitNullDevicePath() },
          });
          if (checkout.exitCode !== 0 || checkout.timedOut) throw new GitWorktreeRequestError("Could not create the retry worktree.");
        } else if (preferences.fastWorktreeCheckout && sparsePaths.length === 0) {
          try {
            const fast = await apfsFastCache.createWorktree({
              cwd: repo.repoRoot,
              worktreePath,
              branch,
              refName: baseCommit,
              gitArgsPrefix: hardening,
              runPostCheckoutHook: createdBy !== "workflow" && !deferSetup,
              fastCheckout: true,
              sparseCheckout: false,
            });
            checkoutMode = fast.mode;
          } catch (fastError) {
            throw new Error(`Could not create the worktree: ${errorMessage(fastError)}`);
          }
        } else {
          await runOk(repo.repoRoot, [...hardening, "worktree", "add", ...(sparsePaths.length > 0 ? ["--no-checkout"] : []), "-b", branch, "--", worktreePath, baseCommit], "Could not create the worktree", LONG_GIT_TIMEOUT_MS);
        }
      } catch (error) {
        if (metadata.readiness) { metadata.readiness = readiness("blocked", "checkout-missing", metadata.readiness); await writeMetadata(repo.bucket, metadata); }
        throw error;
      }
      const sparseCheckout = sparsePaths.length > 0 ? await applySparseCheckout(worktreePath, sparsePaths) : sparseSkipped;
      if (sparseCheckout?.status === "failed") delete metadata.sparsePaths;
      const submodules =
        settingApplies && preferences.submoduleInit !== "skip"
          ? await initializeWorktreeSubmodules(worktreePath, preferences.submoduleInit)
          : undefined;
      if (metadata.readiness) metadata.readiness = readiness("copying", "copying", metadata.readiness);
      await writeMetadata(repo.bucket, metadata);
      const carriedChanges: GitWorktreeCarryResult | undefined = captured
        ? await restoreUncommittedChanges(retry ? runRetry : run, { repoRoot: repo.repoRoot, worktreePath, captured })
        : undefined;
      const checkpointRestore = restoreTree ? await restoreCheckpointTree(runRetry, worktreePath, restoreTree, { ...checkpointEnv, GIT_CONFIG_GLOBAL: getGitNullDevicePath() }) : undefined;
      const included = request.copyIncludedFiles
        ? await copyIncludedFiles(repo.repoRoot, worktreePath)
        : { copiedFiles: [], skippedIncludes: [], includeNotices: [] };
      // Trust first: the worktree tab opens right after this returns and must not ask again.
      const trust = deferSetup ? undefined : await inheritFolderTrust(metadata);
      let environmentSetup: GitWorktreeEnvironmentSetup | undefined;
      if (!deferSetup && metadata.readiness && (carriedChanges?.status === "failed" || checkpointRestore?.status === "failed" || included.skippedIncludes.length > 0)) {
        metadata.readiness = readiness("blocked", carriedChanges?.status === "failed" || checkpointRestore?.status === "failed" ? "carry-failed" : "copy-failed", metadata.readiness);
        await writeMetadata(repo.bucket, metadata);
      } else if (retry && metadata.readiness) {
        // No setup script may change the selected history between restoration and the first prompt.
        metadata.readiness = readiness("ready", "complete", metadata.readiness);
        await writeMetadata(repo.bucket, metadata);
      } else if (!deferSetup && metadata.readiness) environmentSetup = await initializeReadiness(repo, metadata);
      return {
        worktreePath,
        branch,
        baseCommit,
        metadata,
        ...included,
        ...(environmentSetup ? { environmentSetup } : {}),
        ...(trust ? { folderTrust: trust } : {}),
        ...(fetch ? { fetch } : {}),
        ...(carriedChanges ? { carriedChanges } : {}),
        ...(checkpointRestore ? { checkpointRestore } : {}),
        baseSelection,
        ...(sparseCheckout ? { sparseCheckout } : {}),
        ...(submodules ? { submodules } : {}),
        ...(branchNaming ? { branchNaming } : {}),
        ...(checkoutMode ? { checkoutMode } : {}),
      };
  }

  /** The remote default branch (`origin/main`): the current branch's remote, then origin, then others. */
  async function findRemoteDefaultBranch(repoRoot: string): Promise<string | null> {
    const remotes = (await run(repoRoot, ["remote"])).stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const branch = (await run(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
    const upstream = branch ? (await run(repoRoot, ["config", "--get", `branch.${branch}.remote`])).stdout.trim() : "";
    const ordered = [...new Set([upstream, "origin", ...remotes].filter((remote) => remote && remotes.includes(remote)))];
    for (const remote of ordered) {
      const head = await run(repoRoot, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
      const ref = head.stdout.trim();
      if (head.exitCode === 0 && ref) return ref;
    }
    return null;
  }

  /**
   * Submodule initialization for a new worktree (row 3054): the recursive or top-level Update of
   * specs/git-submodule-lifecycle.md for every declared submodule. Undefined when the checkout
   * declares none. A failure is reported, never thrown: the worktree stays usable.
   */
  async function initializeWorktreeSubmodules(
    worktreePath: string,
    mode: Exclude<SubmoduleInitMode, "skip">,
  ): Promise<GitWorktreeSubmoduleInitResult | undefined> {
    const declared = await run(worktreePath, ["config", "--file", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.url$"], { maxOutputBytes: 1024 * 1024 });
    if (declared.exitCode === 1 && !declared.stdout.trim()) return undefined;
    if (declared.exitCode !== 0 || declared.timedOut) {
      return { status: "failed", mode, count: 0, message: `Submodules were not initialized: .gitmodules could not be read (${describeGitFailure(declared)}). Use the Submodules view to update them.` };
    }
    const urls = declared.stdout.split("\0").filter(Boolean).map((record) => record.slice(record.indexOf("\n") + 1));
    if (urls.length === 0) return undefined;
    for (const url of urls) {
      const checked = validateSubmoduleUrl(url);
      if (!checked.ok) {
        return { status: "failed", mode, count: urls.length, message: `Submodules were not initialized: ${checked.reason ?? "a submodule URL is not allowed."} Use the Submodules view to review them.` };
      }
    }
    const updated = await run(worktreePath, ["submodule", "update", "--init", ...(mode === "recursive" ? ["--recursive"] : [])], {
      timeoutMs: SUBMODULE_UPDATE_TIMEOUT_MS,
      maxOutputBytes: 1024 * 1024,
    });
    if (updated.exitCode !== 0 || updated.timedOut) {
      return { status: "failed", mode, count: urls.length, message: `Submodules were not initialized: ${describeGitFailure(updated)}. Use the Submodules view to update them.` };
    }
    const noun = urls.length === 1 ? "submodule" : "submodules";
    const pointer = urls.length === 1 ? "pointer" : "pointers";
    return {
      status: "initialized",
      mode,
      count: urls.length,
      message:
        mode === "recursive"
          ? `${urls.length} ${noun} initialized recursively at the recorded ${pointer}.`
          : `${urls.length} ${noun} initialized at the recorded ${pointer}; nested submodules were not initialized.`,
    };
  }

  /**
   * Cone-mode sparse checkout of a worktree created with `--no-checkout`. Applies
   * `git sparse-checkout init --cone` followed by `git sparse-checkout set -- ...paths`
   * via hardened argument arrays (zero shell interpolation). On failure the full
   * checkout is restored, so the worktree is never left empty.
   */
  async function applySparseCheckout(worktreePath: string, paths: string[]): Promise<GitWorktreeSparseCheckoutResult> {
    const init = await run(worktreePath, ["sparse-checkout", "init", "--cone"]);
    const set =
      init.exitCode === 0 && !init.timedOut
        ? await run(worktreePath, ["sparse-checkout", "set", "--", ...paths])
        : null;
    const filled =
      set && set.exitCode === 0 && !set.timedOut
        ? await run(worktreePath, ["read-tree", "-mu", "HEAD"], { timeoutMs: LONG_GIT_TIMEOUT_MS })
        : null;
    if (filled && filled.exitCode === 0 && !filled.timedOut) {
      return { status: "applied", paths, message: `Checked out ${paths.length} ${paths.length === 1 ? "directory" : "directories"} and the files at the repository root.` };
    }
    const failure = describeGitFailure(filled ?? set ?? init);
    await run(worktreePath, ["sparse-checkout", "disable"]);
    const full = await run(worktreePath, ["read-tree", "-mu", "HEAD"], { timeoutMs: LONG_GIT_TIMEOUT_MS });
    return {
      status: "failed",
      paths: [],
      message: full.exitCode === 0
        ? `Sparse checkout failed, so the full checkout was created: ${failure}`
        : `Sparse checkout failed and the full checkout could not be restored: ${failure}`,
    };
  }

  async function listForCleanup(
    request: GitWorktreeCleanupListRequest,
    onlyPath?: string,
  ): Promise<GitWorktreeCleanupListResult> {
    const repo = await resolveRepo(request.workspacePath);
    const registered = await listRegistered(repo.repoRoot);
    const current = await realpathOrSelf(request.workspacePath);
    const excludePaths = new Set(
      await Promise.all((request.excludePaths ?? []).map((path) => realpathOrSelf(path))),
    );
    const worktrees = await Promise.all(
      registered.map(async (entry, index) => {
        const { managed, metadata } =
          index === 0 ? { managed: false, metadata: null } : await managedMetadata(repo, entry.path);
        return {
          path: entry.path,
          head: entry.head,
          branch: entry.branch,
          isMain: index === 0 || entry.path === repo.repoRoot,
          locked: entry.locked,
          prunable: entry.prunable,
          isManaged: managed,
          isCurrent: entry.path === current || isInside(entry.path, current),
          metadata,
        };
      }),
    );
    if (options?.liveWorktreePaths) {
      const targets = worktrees.filter((entry) => entry.isManaged && (!onlyPath || entry.path === onlyPath));
      const paths = new Set(targets.flatMap(({ path, metadata }) => [path, metadata?.worktreePath ?? path]));
      try {
        const live = new Set(await options.liveWorktreePaths([...paths]));
        for (const { path, metadata } of targets) {
          if (live.has(path) || live.has(metadata?.worktreePath ?? path)) excludePaths.add(path);
        }
      } catch {
        for (const path of paths) excludePaths.add(path);
      }
    }
    const days =
      Number.isInteger(request.olderThanDays) && request.olderThanDays >= 1
        ? request.olderThanDays
        : DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS;
    const verified = new Map<string, { headSha: string; label: string }>();
    for (const entry of request.verifiedMerged ?? []) verified.set(await realpathOrSelf(entry.path), { headSha: entry.headSha, label: entry.label });
    return await evaluateWorktreeCleanup({
      run,
      repoRoot: repo.repoRoot,
      worktrees,
      ...(onlyPath ? { onlyPath } : {}),
      olderThanDays: days,
      excludePaths,
      now: now(),
      ...(request.ignoreAge === true ? { ignoreAge: true } : {}),
      ...(request.protectLocalFiles ? { protectLocalFiles: request.protectLocalFiles } : {}),
      ...(verified.size > 0 ? { verifiedMerged: verified } : {}),
    });
  }

  async function removeRegistered(
    request: GitWorktreeRemoveRequest,
    review?: { request: GitWorktreeCleanupRequest; stamp: string },
  ): Promise<GitWorktreeRemoveResult> {
    const repo = await resolveRepo(request.workspacePath);
    const entry = await findRegisteredWorktree(repo, request.worktreePath);
    if (!entry) {
      return { removed: false, issue: { code: "not-managed", message: "That path is not a worktree of this repository." } };
    }
    if (review && (entry.path !== request.worktreePath || entry.prunable || !(await cleanupDirectoryIdentity(entry.path)))) {
      return { removed: false, issue: { code: "refused", message: "The reviewed checkout is no longer available." } };
    }
    const managed = entry.path === repo.repoRoot ? null : await managedMetadata(repo, entry.path);
    if (!managed?.managed) {
      return {
        removed: false,
        issue: { code: "not-managed", message: "Only worktrees created by Orvlet can be removed here." },
      };
    }
    if (entry.locked) {
      return { removed: false, issue: { code: "refused", message: "The worktree is locked. Unlock it with Git first." } };
    }
    if (entry.prunable) {
      // The directory is already gone; only Git's administrative entry and our metadata remain.
      await run(repo.repoRoot, ["worktree", "prune"]);
      await removeMetadata(repo.bucket, basename(entry.path));
      return { removed: true };
    }
    const metadata = managed.metadata;
    const dirtyStatus = await runOk(
      entry.path,
      ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching"],
      "Could not read worktree status",
    );
    const dirtyEntries = porcelainEntries(dirtyStatus);
    const dirtyFileCount = dirtyEntries.length;
    const onlyLocalFiles = dirtyEntries.every((line) => line.startsWith("!! ") || line.startsWith("?? "));
    const discard = request.discardChanges === true || (request.discardLocalFilesOnly === true && onlyLocalFiles);
    if (dirtyFileCount > 0 && !discard) {
      const ignoredCount = dirtyEntries.filter((line) => line.startsWith("!! ")).length;
      const changedCount = dirtyFileCount - ignoredCount;
      const categories = [
        ...(changedCount > 0 ? [`${changedCount} changed or untracked`] : []),
        ...(ignoredCount > 0 ? [`${ignoredCount} ignored`] : []),
      ].join(" and ");
      const examples = dirtyEntries
        .slice(0, 5)
        .map((line) => JSON.stringify(line.slice(3)))
        .join(", ");
      const omitted = dirtyFileCount - Math.min(dirtyFileCount, 5);
      return {
        removed: false,
        issue: {
          code: "dirty",
          message: `The worktree has ${dirtyFileCount} local Git ${dirtyFileCount === 1 ? "entry" : "entries"} (${categories}). Paths: ${examples}${omitted > 0 ? `, and ${omitted} more` : ""}. Move or commit the entries you want to keep, or confirm that they should be permanently removed.`,
          dirtyFileCount,
        },
      };
    }
    // Cleanup runs (and is awaited, bounded) before Git deletes the directory; a failure is reported only.
    const environmentCleanup = await runEnvironmentCleanup(metadata, entry.path);
    if (environmentCleanup?.status === "running") {
      return { removed: false, issue: { code: "refused", message: environmentCleanup.message }, environmentCleanup };
    }
    if (review) {
      // A hook can change the checkout, create ignored data or start a task.
      const final = await listForCleanup(review.request, entry.path);
      if (!final.candidates.some((item) => item.path === entry.path && item.reviewStamp === review.stamp)) {
        return { removed: false, issue: { code: "refused", message: "The checkout changed during cleanup. Review it again." } };
      }
    }
    const args = ["worktree", "remove"];
    // --force is passed only after the user confirmed that local worktree entries will be lost.
    if (dirtyFileCount > 0 && discard) args.push("--force");
    args.push("--", entry.path);
    const removed = await run(repo.repoRoot, args, { timeoutMs: LONG_GIT_TIMEOUT_MS });
    if (removed.exitCode !== 0) {
      return {
        removed: false,
        issue: { code: "failed", message: describeGitFailure(removed) },
        ...(environmentCleanup ? { environmentCleanup } : {}),
      };
    }
    if (!review) await run(repo.repoRoot, ["worktree", "prune"]);
    await removeMetadata(repo.bucket, basename(entry.path));
    const result: GitWorktreeRemoveResult = { removed: true, ...(environmentCleanup ? { environmentCleanup } : {}) };
    // Only the branch Orvlet created for this worktree (recorded in its metadata) can be deleted.
    const ownBranch =
      metadata?.branch ?? (entry.branch?.startsWith(DEFAULT_WORKTREE_BRANCH_PREFIX) ? entry.branch : null);
    if (request.deleteBranch && entry.branch && entry.branch === ownBranch) {
      const deleted = await run(repo.repoRoot, ["branch", "-d", "--", entry.branch]);
      result.branchDeleted = deleted.exitCode === 0;
      result.branchMessage =
        deleted.exitCode === 0
          ? `Deleted branch ${entry.branch}.`
          : `Kept branch ${entry.branch}: ${describeGitFailure(deleted)}`;
    }
    return result;
  }

  const service: GitWorktreeService = {
    async list(request) {
      const repo = await resolveRepo(request.workspacePath);
      const registered = await listRegistered(repo.repoRoot);
      const current = await realpathOrSelf(request.workspacePath);
      const worktrees: GitWorktreeEntry[] = [];
      for (const [index, entry] of registered.entries()) {
        const { managed: isManaged, metadata } =
          index === 0 ? { managed: false, metadata: null } : await managedMetadata(repo, entry.path);
        let isDirty: boolean | null = null;
        if (request.includeDirtyState !== false && isManaged && !entry.prunable && !entry.isBare) {
          isDirty = await countWorktreeLocalEntries(entry.path).then(
            (count) => count > 0,
            () => null,
          );
        }
        worktrees.push({
          path: entry.path,
          head: entry.head,
          branch: entry.branch,
          isMain: index === 0,
          isBare: entry.isBare,
          isDetached: entry.isDetached,
          locked: entry.locked,
          prunable: entry.prunable,
          isManaged,
          isCurrent: entry.path === current || isInside(entry.path, current),
          isDirty,
          metadata,
        });
      }
      return { repoRoot: repo.repoRoot, managedRoot: repo.bucket, worktrees };
    },

    getReadiness,
    retrySetup,
    repairCheckout,

    create: (request) => createManagedWorktree(request),
    async reconcileCreation(request) {
      if (!request.creationOperationId || !request.taskId || !TASK_ID_PATTERN.test(request.taskId)) return null;
      const repo = await resolveRepo(request.workspacePath);
      const metadata = await readMetadata(repo.bucket, request.taskId);
      if (!metadata || metadata.taskId !== request.taskId ||
          metadata.creationOperation?.id !== request.creationOperationId ||
          metadata.creationOperation.request !== JSON.stringify(request) ||
          metadata.parentWorkspacePath !== request.workspacePath ||
          metadata.parentProjectIdentity !== (request.workspaceIdentity?.trim() || request.workspacePath) ||
          metadata.parentRepoRoot !== repo.repoRoot || metadata.createdBy !== "user" ||
          metadata.readiness?.phase !== "ready" || !(await checkoutMatches(repo, metadata))) return null;
      return { worktreePath: metadata.worktreePath, branch: metadata.branch };
    },

    remove: (request) => removeRegistered(request),

    async apply(request) {
      const repo = await resolveRepo(request.workspacePath);
      const refused = (message: string, detail?: string): GitWorktreeApplyResult => ({
        status: "refused",
        message,
        appliedCommits: [],
        conflictedPaths: [],
        ...(detail ? { detail } : {}),
      });
      const entry = await findRegisteredWorktree(repo, request.worktreePath);
      if (!entry) return refused("That path is not a worktree of this repository.");
      if (entry.path === repo.repoRoot) return refused("Choose a worktree other than the checkout it is applied to.");
      if (!entry.branch || entry.isDetached) return refused("The worktree has no branch to apply.");
      const inProgress = await findOperationInProgress(repo.repoRoot);
      if (inProgress) return refused(`A ${inProgress} is already in progress in the local checkout. Finish or abort it first.`);
      const parentChanges = await runOk(
        repo.repoRoot,
        ["status", "--porcelain=v1", "-z", "--untracked-files=no"],
        "Could not read the local checkout status",
      );
      if (countPorcelainEntries(parentChanges) > 0) {
        return refused("The local checkout has uncommitted changes. Commit or stash them before applying.");
      }
      if ((await countDirtyEntries(entry.path)) > 0) {
        return refused("The worktree has uncommitted changes. Commit them in the worktree before applying.");
      }
      const branchRef = `refs/heads/${entry.branch}`;
      const commits = (await runOk(repo.repoRoot, ["rev-list", "--reverse", `HEAD..${branchRef}`], "Could not list commits"))
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (commits.length === 0) {
        return {
          status: "nothing-to-apply",
          message: `${entry.branch} has no commits that the local checkout does not already have.`,
          appliedCommits: [],
          conflictedPaths: [],
        };
      }
      if (request.mode === "squash") return await applySquash(repo, entry, commits, request);
      let result: GitCommandExecutionResult;
      if (request.mode === "merge") {
        result = await run(
          repo.repoRoot,
          ["merge", "--no-ff", "--no-edit", "-m", `Merge worktree branch '${entry.branch}'`, branchRef],
          { timeoutMs: LONG_GIT_TIMEOUT_MS },
        );
      } else {
        const merges = await runOk(repo.repoRoot, ["rev-list", "--merges", `HEAD..${branchRef}`], "Could not list commits");
        if (merges.trim()) return refused("The worktree branch contains merge commits. Apply it with a merge instead.");
        result = await run(repo.repoRoot, ["cherry-pick", "--allow-empty", ...commits], {
          timeoutMs: LONG_GIT_TIMEOUT_MS,
        });
      }
      if (result.exitCode === 0) {
        return {
          status: "applied",
          message:
            request.mode === "merge"
              ? `Merged ${commits.length} ${commits.length === 1 ? "commit" : "commits"} from ${entry.branch}.`
              : `Cherry-picked ${commits.length} ${commits.length === 1 ? "commit" : "commits"} from ${entry.branch}.`,
          appliedCommits: commits,
          conflictedPaths: [],
        };
      }
      const operation = await findOperationInProgress(repo.repoRoot);
      if (operation) {
        // Never resolve, continue or abort on the user's behalf: report and leave the operation in progress.
        const conflictedPaths = await listConflictedPaths(repo.repoRoot);
        let appliedCommits: string[] = [];
        if (operation === "cherry-pick") {
          const stopped = await run(repo.repoRoot, ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"]);
          const index = commits.indexOf(stopped.stdout.trim());
          appliedCommits = index > 0 ? commits.slice(0, index) : [];
        }
        return {
          status: "conflict",
          message:
            conflictedPaths.length > 0
              ? `The ${operation} stopped with conflicts in ${conflictedPaths.length} ${conflictedPaths.length === 1 ? "file" : "files"}. Resolve them in the local checkout, or abort.`
              : `The ${operation} stopped. Resolve it in the local checkout, or abort.`,
          appliedCommits,
          conflictedPaths,
          detail: describeGitFailure(result),
        };
      }
      return refused(`Git could not ${request.mode === "merge" ? "merge" : "cherry-pick"} the worktree branch.`, describeGitFailure(result));
    },

    async abortApply(request) {
      const repo = await resolveRepo(request.workspacePath);
      if (await isSquashInProgress(repo.repoRoot)) {
        // A squash merge records no MERGE_HEAD; `reset --merge` undoes it and keeps unrelated changes.
        const reset = await run(repo.repoRoot, ["reset", "--merge"], { timeoutMs: LONG_GIT_TIMEOUT_MS });
        if (reset.exitCode !== 0) return { aborted: false, operation: null, message: describeGitFailure(reset) };
        await rm(await gitPath(repo.repoRoot, "SQUASH_MSG"), { force: true });
        return { aborted: true, operation: "merge", message: "Aborted the squash merge." };
      }
      const operation = await findOperationInProgress(repo.repoRoot);
      if (operation !== "merge" && operation !== "cherry-pick") {
        return { aborted: false, operation: null, message: "No merge or cherry-pick is in progress." };
      }
      const result = await run(repo.repoRoot, [operation, "--abort"], { timeoutMs: LONG_GIT_TIMEOUT_MS });
      return result.exitCode === 0
        ? { aborted: true, operation, message: `Aborted the ${operation}.` }
        : { aborted: false, operation, message: describeGitFailure(result) };
    },

    async prune(request) {
      const repo = await resolveRepo(request.workspacePath);
      await runOk(repo.repoRoot, ["worktree", "prune"], "Could not prune worktrees");
      const registered = new Set((await listRegistered(repo.repoRoot)).map((entry) => entry.path));
      const prunedMetadata: string[] = [];
      const orphanedDirectories: string[] = [];
      const chosen = await chosenBucket(repo, (await readPreferences()).rootDirectory);
      for (const bucket of chosen ? [repo.bucket, chosen] : [repo.bucket]) {
        const names = await readdir(bucket).catch(() => [] as string[]);
        for (const name of names) {
          if (name === META_DIR) continue;
          const path = join(bucket, name);
          const info = await lstat(path).catch(() => null);
          if (info?.isDirectory() && !registered.has(path)) orphanedDirectories.push(path);
        }
      }
      const metaNames = await readdir(join(repo.bucket, META_DIR)).catch(() => [] as string[]);
      for (const name of metaNames) {
        if (!name.endsWith(".json")) continue;
        const taskId = name.slice(0, -".json".length);
        const recorded = (await readMetadata(repo.bucket, taskId))?.worktreePath;
        const path = recorded ? await realpathOrSelf(recorded) : join(repo.bucket, taskId);
        if (!registered.has(path) && !(await pathExists(path))) {
          await removeMetadata(repo.bucket, taskId);
          prunedMetadata.push(taskId);
        }
      }
      return { prunedMetadata, orphanedDirectories };
    },

    async removeOrphan(request) {
      if (request.confirm !== true) {
        return { removed: false, message: "Removing an orphaned worktree directory needs confirmation." };
      }
      const repo = await resolveRepo(request.workspacePath);
      const target = resolve(request.directory);
      const chosen = await chosenBucket(repo, (await readPreferences()).rootDirectory);
      if (!isManagedPath(repo.bucket, target) && !(chosen && isManagedPath(chosen, target))) {
        return { removed: false, message: "Only directories inside this repository's Orvlet worktree folder can be removed." };
      }
      const registered = new Set((await listRegistered(repo.repoRoot)).map((entry) => entry.path));
      if (registered.has(await realpathOrSelf(target))) {
        return { removed: false, message: "That directory is a registered worktree. Remove it as a worktree instead." };
      }
      const info = await lstat(target).catch(() => null);
      if (!info?.isDirectory()) return { removed: false, message: "That directory does not exist." };
      await rm(target, { recursive: true, force: false });
      const recorded = await readMetadata(repo.bucket, basename(target));
      if (!recorded || resolve(recorded.worktreePath) === target) await removeMetadata(repo.bucket, basename(target));
      return { removed: true, message: `Removed ${target}.` };
    },

    async listOrphansAcrossRepositories() {
      const root = await realpathOrSelf(managedRoot());
      const bucketNames = await readdir(root).catch(() => [] as string[]);
      const orphans: Array<{ directory: string; repoRoot: string }> = [];
      for (const bucketName of bucketNames) {
        const bucket = join(root, bucketName);
        const metaNames = await readdir(join(bucket, META_DIR)).catch(() => [] as string[]);
        let repo: RepoContext | null = null;
        for (const name of metaNames) {
          if (!name.endsWith(".json")) continue;
          const metadata = await readMetadata(bucket, name.slice(0, -".json".length));
          if (!metadata?.parentRepoRoot) continue;
          const candidate = await resolveRepo(metadata.parentRepoRoot).catch(() => null);
          if (candidate?.bucket === bucket) {
            repo = candidate;
            break;
          }
        }
        // Without a repository that owns this bucket, Git cannot confirm what is orphaned: leave it alone.
        if (!repo) continue;
        const registered = new Set((await listRegistered(repo.repoRoot).catch(() => null))?.map((entry) => entry.path) ?? []);
        if (registered.size === 0) continue;
        for (const name of await readdir(bucket).catch(() => [] as string[])) {
          if (name === META_DIR) continue;
          const path = join(bucket, name);
          const info = await lstat(path).catch(() => null);
          if (info?.isDirectory() && !registered.has(path)) orphans.push({ directory: path, repoRoot: repo.repoRoot });
        }
      }
      return orphans;
    },

    async readInclude(request) {
      const repo = await resolveRepo(request.workspacePath);
      try {
        const content = await readFile(join(repo.repoRoot, WORKTREE_INCLUDE_FILE), "utf8");
        return { exists: true, entries: parseWorktreeInclude(content) };
      } catch {
        return { exists: false, entries: [] };
      }
    },

    listCleanupCandidates: (request) => listForCleanup(request),

    async cleanup(request) {
      const result: GitWorktreeCleanupResult = { removed: [], skipped: [], failed: [] };
      for (const path of new Set(request.worktreePaths)) {
        if (!(await cleanupDirectoryIdentity(path))) {
          result.skipped.push({ path, reason: "The reviewed folder is missing or its path changed." });
          continue;
        }
        // Re-evaluated right before each removal: a worktree that became dirty, got a new unmerged
        // commit or started a task since the list was shown is skipped.
        const fresh = await listForCleanup(request, path);
        const stamp = fresh.candidates.find((candidate) => candidate.path === path)?.reviewStamp;
        if (!stamp) {
          const kept = fresh.kept.find((entry) => entry.path === path);
          result.skipped.push({ path, reason: kept?.reason ?? "It is not a worktree Orvlet can clean up." });
          continue;
        }
        if (request.reviewed !== undefined) {
          const selected = Array.isArray(request.reviewed) ? request.reviewed.filter((entry) => entry?.path === path) : [];
          if (selected.length !== 1 || selected[0]?.reviewStamp !== stamp) {
            result.skipped.push({ path, reason: "The selected checkout changed. Review it again." });
            continue;
          }
        }
        try {
          const removed = await removeRegistered({
            workspacePath: request.workspacePath,
            worktreePath: path,
            ...(request.protectLocalFiles && request.protectLocalFiles !== "all" ? { discardLocalFilesOnly: true } : {}),
          }, { request, stamp });
          if (removed.removed) result.removed.push(path);
          else if (removed.issue?.code === "refused") result.skipped.push({ path, reason: removed.issue.message });
          else result.failed.push({ path, message: removed.issue?.message ?? "The worktree was not removed." });
        } catch (error) {
          result.failed.push({ path, message: errorMessage(error) });
        }
      }
      return result;
    },

    async parkCheckout(input) {
      const request = worktreeParkingRequestSchema.parse(input);
      if (request.workspaceIdentity?.trim() || request.worktreeIdentity?.trim()) throw new GitWorktreeRequestError("Park is available only for local checkouts.");
      const capture = await service.prepareParking(request);
      const repo = await resolveRepo(request.workspacePath);
      const directory = parkingDirectory(repo, capture.manifest.recoveryId);
      await withParkingAdmission(repo, { workspacePath: capture.manifest.worktreePath }, async () => {
        const metadata = await readMetadata(repo.bucket, capture.manifest.taskId);
        const entry = await findRegisteredWorktree(repo, capture.manifest.worktreePath);
        if (!metadata || metadata.worktreePath !== capture.manifest.worktreePath || metadata.branch !== capture.manifest.branch || metadata.parentProjectIdentity !== request.workspacePath || !entry || entry.locked || entry.prunable || entry.path === repo.repoRoot) throw new GitWorktreeRequestError("The managed checkout identity changed; recovery data retained.");
        await reclaimParkingCheckout({ run, directory, repoRoot: repo.repoRoot,
          assertIdle: () => requireParkingIdle({ workspacePath: capture.manifest.worktreePath }),
          ...(options?.externalParkingUse ? { externalUse: options.externalParkingUse } : {}) });
      }, true);
      return { recoveryId: capture.manifest.recoveryId, createdAt: capture.manifest.createdAt, branch: capture.manifest.branch,
        sourceWorktreePath: capture.manifest.worktreePath, sourceWorkspaceIdentity: capture.manifest.workspaceIdentity, state: "parked", reclaimAllowed: false };
    },

    async restoreParked(input) {
      const request = gitWorktreeParkingRecoveryRequestSchema.parse(input);
      if (request.workspaceIdentity?.trim()) throw new GitWorktreeRequestError("Park restore is available only for local checkouts.");
      const repo = await resolveRepo(request.workspacePath);
      const directory = parkingDirectory(repo, request.recoveryId);
      await assertParkingDirectory(repo, directory);
      const manifest = await verifyWorktreeParkingCapture({ run, directory, repoRoot: repo.repoRoot });
      if ((manifest.parentProjectIdentity || manifest.repoRoot) !== request.workspacePath || manifest.workspaceIdentity !== manifest.worktreePath) throw new GitWorktreeRequestError("The capture has a different workspace identity.");
      let metadata = await readMetadata(repo.bucket, manifest.taskId);
      if (!metadata || metadata.worktreePath !== manifest.worktreePath || metadata.branch !== manifest.branch || metadata.parentRepoRoot !== repo.repoRoot || metadata.parentProjectIdentity !== request.workspacePath) throw new GitWorktreeRequestError("Original task metadata changed; recovery data retained.");
      const prior = await readParkingReclaimJournal(directory);
      return await withParkingAdmission(repo, { workspacePath: manifest.worktreePath }, async () => {
      let journal = await restoreParkedCheckout({ run, directory, repoRoot: repo.repoRoot,
        assertIdle: () => requireParkingIdle({ workspacePath: manifest.worktreePath }) });
      let checkout: GitWorktreeCreateResult = { worktreePath: manifest.worktreePath, branch: manifest.branch, baseCommit: manifest.head, metadata: metadata!, copiedFiles: [], skippedIncludes: [] };
      // An interrupted Park whose checkout was never removed: it stays as it was, with its existing readiness.
      if (journal.phase === "retained") return { recoveryId: request.recoveryId, checkout, alreadyRecovered: true, reclaimAllowed: false };
        await withReadinessLock(manifest.worktreePath, async () => {
          metadata = (await readMetadata(repo.bucket, manifest.taskId))!;
          if (!metadata || metadata.worktreePath !== manifest.worktreePath || metadata.branch !== manifest.branch) throw new GitWorktreeRequestError("Original task metadata changed before setup.");
          await verifyParkingContent(run, directory, manifest.worktreePath, manifest);
          if (!journal.setupAdmitted) {
            journal = { ...journal, setupAdmitted: true };
            await writeParkingReclaimJournal(directory, journal);
            const folderTrust = await inheritFolderTrust(metadata);
            metadata.readiness = readiness("copying", "copying", { ...metadata.readiness!, generation: randomUUID(), ownerId });
            await writeMetadata(repo.bucket, metadata);
            const environmentSetup = await initializeReadiness(repo, metadata);
            checkout = { ...checkout, metadata, ...(folderTrust ? { folderTrust } : {}), ...(environmentSetup ? { environmentSetup } : {}) };
          }
        });
      return { recoveryId: request.recoveryId, checkout, alreadyRecovered: prior?.phase === "restored", reclaimAllowed: false };
      }, true);
    },

    async prepareParking(input) {
      const request = worktreeParkingRequestSchema.parse(input);
      const repo = await resolveRepo(request.workspacePath);
      const entry = await findRegisteredWorktree(repo, request.worktreePath);
      if (!entry || entry.path === repo.repoRoot || entry.locked || entry.prunable) throw new GitWorktreeRequestError("Parking capture requires a registered, unlocked, non-main checkout.");
      const managed = await managedMetadata(repo, entry.path);
      if (!managed.managed || !managed.metadata || managed.metadata.parentRepoRoot !== repo.repoRoot) throw new GitWorktreeRequestError("Parking capture requires this repository's managed checkout metadata.");
      const parentIdentity = request.workspaceIdentity?.trim() || request.workspacePath;
      if (managed.metadata.parentProjectIdentity !== parentIdentity) throw new GitWorktreeRequestError("The checkout belongs to a different parent workspace identity.");
      const target = { workspacePath: entry.path, ...(request.worktreeIdentity?.trim() ? { workspaceIdentity: request.worktreeIdentity.trim() } : {}) };
      return await withParkingAdmission(repo, target, async () => {
        const capture = await captureWorktreeParking({ run, bucket: repo.bucket, metadata: { ...managed.metadata!, worktreePath: entry.path }, workspaceIdentity: target.workspaceIdentity || entry.path });
        await requireParkingIdle(target);
        return capture;
      });
    },

    async listParking(input) {
      const request = gitWorktreeParkingListRequestSchema.parse(input);
      const repo = await resolveRepo(request.workspacePath);
      const identity = request.workspaceIdentity?.trim() || request.workspacePath;
      const result: GitWorktreeParkingListResult = { captures: [], issues: [] };
      const root = join(repo.bucket, ".parking");
      const entries = await readdir(root).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
      for (const id of entries.filter((id) => /^[0-9a-f-]{36}$/u.test(id))) {
        try {
          const directory = parkingDirectory(repo, id);
          await assertParkingDirectory(repo, directory);
          const manifest = await verifyWorktreeParkingCapture({ run, directory, repoRoot: repo.repoRoot });
          if ((manifest.parentProjectIdentity || manifest.repoRoot) !== identity) continue;
          const parked = await readParkingReclaimJournal(directory);
          const record = await readParkingRecoveryRecord(directory);
          if (record && record.recoveryId !== id) throw new Error("The recovery record has a different identity.");
          result.captures.push({ recoveryId: id, createdAt: manifest.createdAt, branch: manifest.branch, sourceWorktreePath: manifest.worktreePath,
            sourceWorkspaceIdentity: manifest.workspaceIdentity, state: parked ? parked.phase === "parked" ? "parked" : parked.phase === "restored" ? "restored" : parked.phase === "restoring" ? "restoring" : parked.phase === "retained" ? "captured" : "interrupted" : record?.phase === "verified" ? "recovered" : record ? "incomplete" : "captured",
            ...(record?.targetPath ? { recoveredWorktreePath: record.targetPath } : {}), reclaimAllowed: false });
        } catch { result.issues.push({ recoveryId: id, message: "This recovery copy is incomplete or could not be verified. Its data was retained." }); }
      }
      return result;
    },

    async recoverParking(input) {
      const request = gitWorktreeParkingRecoveryRequestSchema.parse(input);
      const repo = await resolveRepo(request.workspacePath);
      const directory = parkingDirectory(repo, request.recoveryId);
      await assertParkingDirectory(repo, directory);
      const manifest = await verifyWorktreeParkingCapture({ run, directory, repoRoot: repo.repoRoot });
      if (manifest.recoveryId !== request.recoveryId || (manifest.parentProjectIdentity || manifest.repoRoot) !== (request.workspaceIdentity?.trim() || request.workspacePath)) throw new GitWorktreeRequestError("The recovery copy belongs to a different workspace identity.");
      if (!manifest.workingFiles || !manifest.missingTrackedFiles) throw new GitWorktreeRequestError("This historical capture requires a new verified recovery copy before recovery.");
      const source = { workspacePath: manifest.worktreePath, ...(manifest.workspaceIdentity !== manifest.worktreePath ? { workspaceIdentity: manifest.workspaceIdentity } : {}) };
      return await withParkingAdmission(repo, source, async () => {
        let record = await readParkingRecoveryRecord(directory);
        const taskId = `recovery-${request.recoveryId}`;
        if (record && (record.recoveryId !== request.recoveryId || record.taskId !== taskId)) throw new GitWorktreeRequestError("The recovery record has a different checkout identity.");
        const wasRecovered = record?.phase === "verified";
        let metadata = await readMetadata(repo.bucket, taskId);
        let checkout: GitWorktreeCreateResult;
        if (metadata) {
          const entry = await findRegisteredWorktree(repo, metadata.worktreePath);
          if (!entry || entry.locked || entry.prunable || entry.head !== manifest.head || entry.branch !== metadata.branch || metadata.baseCommit !== manifest.head || metadata.parentProjectIdentity !== (request.workspaceIdentity?.trim() || request.workspacePath) || (record?.targetPath && record.targetPath !== entry.path) || (record?.branch && record.branch !== entry.branch)) throw new GitWorktreeRequestError("The preserved recovery checkout changed. Inspect it before trying again.");
          await requireParkingIdle({ workspacePath: entry.path });
          try { await verifyParkingContent(run, directory, entry.path, manifest); }
          catch { throw new GitWorktreeRequestError(`The recovery checkout is incomplete or changed: ${entry.path}. It was retained; recovery was not reapplied.`); }
          checkout = { worktreePath: entry.path, branch: metadata.branch, baseCommit: manifest.head, metadata: metadata!, copiedFiles: [], skippedIncludes: [] };
        } else {
          if (record?.targetPath) {
            if (record.phase !== "allocated" || !record.branch || basename(record.targetPath) !== taskId || basename(dirname(record.targetPath)) !== repo.repoHash) throw new GitWorktreeRequestError(`The recorded recovery checkout needs inspection: ${record.targetPath}. Its data was retained.`);
            const existing = await findRegisteredWorktree(repo, record.targetPath);
            if (existing || await pathExists(record.targetPath)) throw new GitWorktreeRequestError(`Recovery allocation was interrupted: ${record.targetPath}. The checkout was retained; a duplicate was not created.`);
          } else {
            const preferences = await readPreferences();
            const bucket = await targetBucket(repo, preferences.rootDirectory);
            const path = join(bucket, taskId);
            const branch = await chooseBranch(repo.repoRoot, preferences.branchPrefix, toWorktreeBranchSlug(`Recovered ${manifest.branch}`), taskId);
            record = { version: 1, recoveryId: request.recoveryId, taskId, phase: "allocated", targetPath: path, branch, setupAdmitted: false };
            // The exact destination is durable before Git can create anything, even if preferences change.
            await writeParkingRecoveryRecord(directory, record);
          }
          try {
          checkout = await createManagedWorktree({ workspacePath: request.workspacePath, ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}), taskId, title: `Recovered ${manifest.branch}`, baseRef: manifest.head, copyIncludedFiles: false, createdBy: "user" }, true, { path: record.targetPath!, branch: record.branch! });
          } catch { throw new GitWorktreeRequestError(`Recovery allocation could not complete: ${record.targetPath}. Any created data and the recovery copy were retained.`); }
          metadata = checkout.metadata;
          record = { ...record, phase: "restoring", targetPath: checkout.worktreePath, branch: checkout.branch };
          await writeParkingRecoveryRecord(directory, record);
          try { await restoreParkingContent(run, directory, checkout.worktreePath, manifest); }
          catch { throw new GitWorktreeRequestError(`Recovery could not complete: ${checkout.worktreePath}. The original checkout, partial recovery and recovery copy were retained.`); }
        }
        record = { ...record!, version: 1, recoveryId: request.recoveryId, taskId, phase: "verified", targetPath: checkout.worktreePath, branch: checkout.branch, setupAdmitted: record?.setupAdmitted ?? false };
        await requireParkingIdle(source);
        await requireParkingIdle({ workspacePath: checkout.worktreePath });
        // Record admission before setup: a crash must not cause an automatic second script launch.
        await withReadinessLock(checkout.worktreePath, async () => {
          if (!record!.setupAdmitted) {
            record!.setupAdmitted = true;
            await writeParkingRecoveryRecord(directory, record!);
            const folderTrust = await inheritFolderTrust(checkout.metadata);
            checkout.metadata.readiness = readiness("copying", "copying", { ...checkout.metadata.readiness!, generation: randomUUID(), ownerId });
            await writeMetadata(repo.bucket, checkout.metadata);
            const environmentSetup = await initializeReadiness(repo, checkout.metadata);
            checkout = { ...checkout, ...(folderTrust ? { folderTrust } : {}), ...(environmentSetup ? { environmentSetup } : {}) };
          } else await writeParkingRecoveryRecord(directory, record!);
        });
        return { recoveryId: request.recoveryId, checkout, alreadyRecovered: wasRecovered, reclaimAllowed: false };
      });
    },

    async noteUse(request) {
      if (request.workspaceIdentity?.trim()) return { recorded: false };
      const path = resolve(request.workspacePath);
      const taskId = basename(path);
      const repoHash = basename(dirname(path));
      if (!TASK_ID_PATTERN.test(taskId) || !/^[a-f0-9]{16}$/.test(repoHash)) return { recorded: false };
      const bucket = join(managedRoot(), repoHash);
      const metadata = await readMetadata(bucket, taskId);
      if (!metadata || resolve(metadata.worktreePath) !== path) return { recorded: false };
      const at = now().toISOString();
      const retention = { ...metadata.retention };
      if (request.event === "opened") retention.lastOpenedAt = at;
      else if (request.event === "archived") retention.archivedAt = at;
      else delete retention.archivedAt;
      metadata.retention = retention;
      await writeMetadata(bucket, metadata);
      return { recorded: true };
    },

    async findParked(request) {
      if (request.workspaceIdentity?.trim()) return null;
      const path = resolve(request.workspacePath);
      const taskId = basename(path);
      const repoHash = basename(dirname(path));
      if (!TASK_ID_PATTERN.test(taskId) || !/^[a-f0-9]{16}$/.test(repoHash)) return null;
      const metadata = await readMetadata(join(managedRoot(), repoHash), taskId);
      if (!metadata || resolve(metadata.worktreePath) !== path) return null;
      let directory: string;
      try {
        const pointer = JSON.parse(await readFile(join(dirname(path), `.${basename(path)}.orvlet-parking.json`), "utf8")) as { directory?: unknown };
        if (typeof pointer.directory !== "string") return null;
        directory = pointer.directory;
      } catch {
        return null;
      }
      const journal = await readParkingReclaimJournal(directory).catch(() => null);
      if (!journal || resolve(journal.path) !== path || journal.phase === "restored" || journal.phase === "retained") return null;
      return {
        recoveryId: basename(directory),
        parentWorkspacePath: metadata.parentProjectIdentity,
        branch: metadata.branch,
        ...(metadata.retention?.parkedAt ? { parkedAt: metadata.retention.parkedAt } : {}),
        ...(metadata.retention?.parkReason ? { reason: metadata.retention.parkReason } : {}),
      };
    },

    async describeThreadWorktree(request) {
      try {
        const repo = await resolveRepo(request.workspacePath);
        const path = await realpathOrSelf(request.workspacePath);
        const { managed, metadata } = await managedMetadata(repo, path);
        if (!managed || !metadata || metadata.createdBy !== "user" || metadata.permanent === true || metadata.worktreePath === metadata.parentRepoRoot) return null;
        return { worktreePath: path, branch: metadata.branch, parentWorkspacePath: metadata.parentWorkspacePath, parentProjectIdentity: metadata.parentProjectIdentity };
      } catch {
        return null;
      }
    },

    async listManagedWorktrees() {
      const root = managedRoot();
      const entries: GitWorktreeMetadata[] = [];
      for (const bucketName of await readdir(root).catch(() => [] as string[])) {
        if (!/^[a-f0-9]{16}$/.test(bucketName)) continue;
        for (const name of await readdir(join(root, bucketName, META_DIR)).catch(() => [] as string[])) {
          if (!name.endsWith(".json")) continue;
          const metadata = await readMetadata(join(root, bucketName), name.slice(0, -".json".length));
          if (metadata && (await pathExists(metadata.worktreePath))) entries.push(metadata);
        }
      }
      return entries;
    },

    async runRetention(policy, ports) {
      const result: GitWorktreeRetentionResult = { parked: [], kept: [] };
      if (policy.archivedAfterDays === null && policy.keepLimit === null) return result;
      const root = managedRoot();
      const day = 24 * 60 * 60 * 1000;
      const at = (value: string | undefined) => (value ? Date.parse(value) || 0 : 0);
      const entries: GitWorktreeMetadata[] = [];
      for (const bucketName of await readdir(root).catch(() => [] as string[])) {
        if (!/^[a-f0-9]{16}$/.test(bucketName)) continue;
        for (const name of await readdir(join(root, bucketName, META_DIR)).catch(() => [] as string[])) {
          if (!name.endsWith(".json")) continue;
          const metadata = await readMetadata(join(root, bucketName), name.slice(0, -".json".length));
          // Task worktrees only: workflow and attempt worktrees belong to their run or attempt set.
          // A permanent worktree is never parked, whatever its tasks or the keep limit say.
          if (metadata && metadata.createdBy === "user" && metadata.permanent !== true && (await pathExists(metadata.worktreePath))) entries.push(metadata);
        }
      }
      const lastUsed = (metadata: GitWorktreeMetadata) => Math.max(at(metadata.retention?.lastOpenedAt), at(metadata.retention?.archivedAt), at(metadata.createdAt));
      const reasons = new Map<string, "archived" | "keep-limit">();
      if (policy.archivedAfterDays !== null) {
        for (const metadata of entries) {
          const archivedAt = at(metadata.retention?.archivedAt);
          if (!archivedAt) continue;
          if (now().getTime() - Math.max(archivedAt, at(metadata.retention?.lastOpenedAt)) < policy.archivedAfterDays * day) continue;
          // Every task of the worktree must be archived; one in use keeps it.
          if (await ports?.hasUnarchivedTasks?.(metadata.worktreePath).catch(() => true)) continue;
          reasons.set(metadata.worktreePath, "archived");
        }
      }
      if (policy.keepLimit !== null) {
        const byRepository = new Map<string, GitWorktreeMetadata[]>();
        for (const metadata of entries) byRepository.set(metadata.parentRepoRoot, [...(byRepository.get(metadata.parentRepoRoot) ?? []), metadata]);
        for (const list of byRepository.values()) {
          const ordered = [...list].sort((left, right) => lastUsed(right) - lastUsed(left));
          for (const metadata of ordered.slice(policy.keepLimit)) if (!reasons.has(metadata.worktreePath)) reasons.set(metadata.worktreePath, "keep-limit");
        }
      }
      const excluded = new Set((policy.excludePaths ?? []).map((path) => resolve(path)));
      for (const metadata of entries) {
        const reason = reasons.get(metadata.worktreePath);
        if (!reason) continue;
        if (excluded.has(resolve(metadata.worktreePath))) {
          result.kept.push({ worktreePath: metadata.worktreePath, reason: "The worktree is open in a window." });
          continue;
        }
        try {
          // A verified snapshot of every change comes first; Park removes the checkout only after it.
          const parked = await service.parkCheckout({ workspacePath: metadata.parentProjectIdentity, worktreePath: metadata.worktreePath, confirm: true });
          const latest = await readMetadata(join(root, basename(dirname(resolve(metadata.worktreePath)))), metadata.taskId);
          if (latest) {
            latest.retention = { ...latest.retention, parkedAt: now().toISOString(), parkReason: reason };
            await writeMetadata(join(root, basename(dirname(resolve(metadata.worktreePath)))), latest);
          }
          result.parked.push({ worktreePath: metadata.worktreePath, branch: metadata.branch, recoveryId: parked.recoveryId, reason });
          log.info(undefined, "parked a task worktree", { reason });
        } catch (error) {
          result.kept.push({ worktreePath: metadata.worktreePath, reason: errorMessage(error) });
        }
      }
      return result;
    },

    async createForWorkflow(params) {
      try {
        const created = await service.create({
          workspacePath: params.workspace.workspacePath,
          ...(params.workspace.workspaceIdentity ? { workspaceIdentity: params.workspace.workspaceIdentity } : {}),
          title: params.label?.trim() || "workflow",
          createdBy: "workflow",
          copyIncludedFiles: false,
        });
        return { ok: true, worktreePath: created.worktreePath, branch: created.branch, baseCommit: created.baseCommit };
      } catch (error) {
        return { ok: false, errorMessage: error instanceof Error ? error.message : String(error) };
      }
    },

    async syncFastWorktreeCheckout(enabled: boolean): Promise<void> {
      await apfsFastCache.setEnabled(enabled);
    },

    async clearFastWorktreeCache(): Promise<void> {
      await apfsFastCache.clear();
    },
  };
  return service;
}
