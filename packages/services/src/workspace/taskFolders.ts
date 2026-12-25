/**
 * Coordinated multi-repository task-folder worktree lifecycle and approval-gated `worktreeLayout`
 * runner (specs/multi-folder-projects.md, row 3289).
 */
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { mkdir, readlink, realpath, stat, symlink, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSafeGitRefName } from "@orvlet/shared";
import { isPathInsideOrEqual } from "@orvlet/shared/node";
import {
  computeWorktreeLayoutHash, pickCoordinatedBranchName, resolveTaskFolderProjectKey,
  resolveTaskFolderRepositoryIdentity, taskFolderBaseBranchName, taskFolderLaunchRequestSchema, taskFolderManifestSchema,
  taskFolderRewindResultSchema, worktreeLayoutApprovalGrantSchema, worktreeLayoutConfigSchema,
  type AttachRepositoryToTaskFolderRequest, type RestoreMissingTaskFolderWorktreesRequest,
  type RestoreMissingTaskFolderWorktreesResult, type RewindTaskFolderRequest,
  type RunWorktreeLayoutRequest, type RunWorktreeLayoutResult, type TaskFolderLaunchRequest,
  type TaskFolderManifest, type TaskFolderRepoMember, type TaskFolderRewindResult,
  type TaskFolderSkippedRepo, type TaskFolderSkippedRepoReason, type TrackedRepository,
} from "@orvlet/shared/task-folders";
import { createGitCommandProvider, type GitCommandProvider } from "../git/providers/gitCommandProvider.js";
import { getOrvletDataRootDir } from "../paths.js";
import { createTaskFolderStore, resolveProjectCandidateRepositories, type TaskFolderStore } from "./taskFolderStore.js";
import { allocateTaskFolderRoot, checkTaskDirectory, checkTaskManifest, checkoutState, clearTaskDirectories, pathInfo, removeRegisteredCheckout } from "./taskFolderSafety.js";
import { addTaskCheckout, listLocalBranches, hasDirtyWorktreeChanges, rollbackCheckout } from "./taskFolderMemberGit.js";
import { commonDirectoryAncestor, inspectGitDirectoryMarker, linkPlainProjectEntries, mapRepositoryToWorktreePath } from "./workspaceFolderDiscovery.js";

export type {
  AttachRepositoryToTaskFolderRequest, RestoreMissingTaskFolderWorktreesRequest,
  RestoreMissingTaskFolderWorktreesResult, RewindTaskFolderRequest, RunWorktreeLayoutRequest, RunWorktreeLayoutResult,
};

const DEFAULT_LAYOUT_TIMEOUT_MS = 600_000;
const MAX_LAYOUT_OUTPUT_BYTES = 4 * 1024 * 1024;
const SCRUBBED_LAYOUT_GIT_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;
const projectLayoutTails = new Map<string, Promise<void>>();

export class TaskFolderError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "TaskFolderError"; }
}

export class WorktreeLayoutApprovalError extends TaskFolderError {
  constructor(message: string) { super(message); this.name = "WorktreeLayoutApprovalError"; }
}

export interface TaskFoldersDeps { store?: TaskFolderStore; gitCommandProvider?: GitCommandProvider; worktreesRootDir?: string; now?: () => Date; }

const pathDepth = (target: string): number => resolve(target).split(sep).length;
const resolveDefaults = (deps: TaskFoldersDeps = {}) => ({
  store: deps.store ?? createTaskFolderStore(),
  git: deps.gitCommandProvider ?? createGitCommandProvider(),
  worktreesRootDir: deps.worktreesRootDir ?? join(getOrvletDataRootDir(), "worktrees"),
  now: deps.now ?? (() => new Date()),
});

async function resolveCommitSha(git: GitCommandProvider, cwd: string, refSpec: string): Promise<string | null> {
  if (refSpec.startsWith("-")) return null;
  const res = await git.run({ cwd, args: ["rev-parse", "--verify", "--quiet", "--end-of-options", `${refSpec}^{commit}`], trust: "read" });
  const sha = res.stdout.trim();
  return res.exitCode === 0 && /^[0-9a-f]{40,64}$/iu.test(sha) ? sha : null;
}

function checkedBaseBranch(value: string | undefined): string | undefined {
  const parsed = taskFolderLaunchRequestSchema.shape.baseBranch.safeParse(value);
  if (!parsed.success) throw new TaskFolderError("This is not a valid Git base branch name. Supply a branch name such as main.");
  return parsed.data;
}

async function resolveRepositoryStart(git: GitCommandProvider, cwd: string, baseBranch?: string, startFromOrigin?: boolean) {
  const wanted = baseBranch === undefined ? undefined : taskFolderBaseBranchName(baseBranch);
  if (wanted !== undefined && !isSafeGitRefName(wanted)) throw new TaskFolderError("This is not a valid Git base branch name.");
  if (startFromOrigin && wanted && wanted !== "HEAD") {
    await git.run({ cwd, args: ["fetch", "--quiet", "--end-of-options", "origin", wanted], trust: "user-action" }).catch(() => null);
  }
  const candidates = wanted && wanted !== "HEAD" ? [`refs/heads/${wanted}`, `refs/remotes/origin/${wanted}`, wanted] : [];
  const sym = await git.run({ cwd, args: ["symbolic-ref", "--quiet", "--short", "HEAD"], trust: "read" });
  if (sym.exitCode === 0 && sym.stdout.trim()) candidates.push(sym.stdout.trim());
  candidates.push("refs/remotes/origin/HEAD", "HEAD");
  for (const candidate of candidates) {
    const sha = await resolveCommitSha(git, cwd, candidate);
    if (sha) return { baseRef: candidate, baseCommit: sha };
  }
  throw new TaskFolderError(`Repository at ${cwd} has no valid commit to branch from.`);
}

async function checkoutWorktree(git: GitCommandProvider, repoPath: string, worktreePath: string, branch: string, startRef: string, label: string, requireNew = false) {
  await checkTaskDirectory(dirname(worktreePath), dirname(worktreePath));
  await mkdir(dirname(worktreePath), { recursive: true });
  const occupant = await pathInfo(worktreePath);
  if (occupant && !occupant.isDirectory()) {
    throw new TaskFolderError("The checkout location is already occupied.");
  }
  const hadBranch = (await listLocalBranches(git, repoPath)).includes(branch);
  if (hadBranch && requireNew) throw new TaskFolderError("The task branch is already in use.");
  const newCommit = hadBranch ? undefined : await resolveCommitSha(git, repoPath, startRef);
  if (newCommit === null) throw new TaskFolderError("The task branch has no valid starting commit.");
  try {
    await addTaskCheckout(git, repoPath, worktreePath, branch, newCommit);
  } catch (cause) {
    throw new TaskFolderError(`Could not create worktree for ${label}.`, { cause });
  }
  return { hadBranch };
}

async function loadExistingManifest(store: TaskFolderStore, workspacePath: string, workspaceIdentity: string | undefined, taskId: string) {
  const target = { workspacePath, workspaceIdentity };
  const manifest = await store.getTaskFolder(target, taskId);
  if (!manifest) throw new TaskFolderError(`Task folder "${taskId}" was not found for project "${resolveTaskFolderProjectKey(target)}".`);
  return manifest;
}

export async function createTaskFolder(request: TaskFolderLaunchRequest, deps: TaskFoldersDeps = {}): Promise<TaskFolderManifest> {
  const parsed = taskFolderLaunchRequestSchema.parse(request);
  const { store, git, worktreesRootDir, now } = resolveDefaults(deps);
  const target = { workspacePath: parsed.workspacePath, workspaceIdentity: parsed.workspaceIdentity };
  const projectKey = resolveTaskFolderProjectKey(target);
  if (!(await stat(resolve(parsed.workspacePath)).catch(() => null))?.isDirectory()) {
    throw new TaskFolderError(`Project workspace path does not exist or is not a directory: ${parsed.workspacePath}`);
  }
  const realProjectRoot = await realpath(resolve(parsed.workspacePath));
  const rootGit = await inspectGitDirectoryMarker(realProjectRoot);
  const projectIsRepo = rootGit.isGitRepository && !rootGit.isLinkedWorktree && !rootGit.isSubmoduleGitDir;
  const candidateMap = await resolveProjectCandidateRepositories(store, target, realProjectRoot, parsed.trackedFolders);

  let selectedRepos: TrackedRepository[];
  if (parsed.repositories !== undefined) {
    const chosen = new Map<string, TrackedRepository>();
    for (const rawRepo of parsed.repositories) {
      const real = await realpath(resolve(rawRepo)).catch(() => resolve(rawRepo));
      const known = candidateMap.get(real) ?? (real === realProjectRoot && projectIsRepo ? { path: realProjectRoot, name: basename(realProjectRoot) || "project" } : undefined);
      if (!known) throw new TaskFolderError(`Repository "${rawRepo}" is not tracked by project "${projectKey}".`);
      chosen.set(real, known);
    }
    selectedRepos = [...chosen.values()];
  } else {
    if (projectIsRepo && !candidateMap.has(realProjectRoot)) candidateMap.set(realProjectRoot, { path: realProjectRoot, name: basename(realProjectRoot) || "project" });
    selectedRepos = [...candidateMap.values()];
  }
  if (selectedRepos.length === 0) throw new TaskFolderError(`No repositories were selected to create task folder "${parsed.taskId}".`);

  const anchorPath = commonDirectoryAncestor([realProjectRoot, ...candidateMap.keys(), ...selectedRepos.map((r) => r.path)]);
  const rootPath = await allocateTaskFolderRoot(worktreesRootDir, projectKey, anchorPath, parsed.taskId);
  const realRootPath = await realpath(rootPath);
  if (realRootPath !== rootPath) throw new TaskFolderError("The managed task folder was redirected.");
  const projectPath = mapRepositoryToWorktreePath(realRootPath, anchorPath, realProjectRoot);
  const selectedIncludesProjectRoot = selectedRepos.some((repo) => repo.path === realProjectRoot);
  const createdMembers: TaskFolderRepoMember[] = [];
  const newlyCreatedBranchRepos = new Set<string>();
  let coordinatedBranch = parsed.branch;

  try {
    const branchLists: string[][] = [];
    for (const repo of selectedRepos) {
      if (await realpath(repo.path) !== repo.path || !(await pathInfo(join(repo.path, ".git")))?.isDirectory()) throw new TaskFolderError(`Selected path is not a Git repository: ${repo.path}`);
      branchLists.push(await listLocalBranches(git, repo.path));
    }
    coordinatedBranch = pickCoordinatedBranchName(parsed.branch, branchLists);
    if (!selectedIncludesProjectRoot) {
      await linkPlainProjectEntries(realProjectRoot, projectPath, new Set([...candidateMap.keys(), ...selectedRepos.map((r) => r.path)]));
    }
    const timestamp = now().toISOString();
    for (const repo of [...selectedRepos].sort((a, b) => pathDepth(a.path) - pathDepth(b.path))) {
      const start = await resolveRepositoryStart(git, repo.path, parsed.baseBranch, parsed.startFromOrigin);
      const worktreePath = mapRepositoryToWorktreePath(realRootPath, anchorPath, repo.path);
      await checkTaskDirectory(realRootPath, worktreePath);
      const { hadBranch } = await checkoutWorktree(git, repo.path, worktreePath, coordinatedBranch, start.baseCommit, `${repo.name} (${repo.path})`, true);
      if (!hadBranch) newlyCreatedBranchRepos.add(repo.path);
      createdMembers.push({
        name: repo.name, repositoryPath: repo.path,
        repositoryIdentity: resolveTaskFolderRepositoryIdentity({ projectWorkspacePath: parsed.workspacePath, projectWorkspaceIdentity: parsed.workspaceIdentity, repositoryPath: repo.path }),
        worktreePath, branch: coordinatedBranch, baseRef: start.baseRef, baseCommit: start.baseCommit, attachedAt: timestamp,
      });
    }
    return await store.putTaskFolder(taskFolderManifestSchema.parse({
      taskId: parsed.taskId, workspacePath: parsed.workspacePath,
      ...(parsed.workspaceIdentity ? { workspaceIdentity: parsed.workspaceIdentity } : {}),
      projectKey, rootPath: realRootPath, realRootPath, anchorPath, projectPath,
      projectIsWorktree: selectedIncludesProjectRoot && projectIsRepo, branch: coordinatedBranch,
      ...(parsed.baseBranch ? { baseBranch: parsed.baseBranch } : {}),
      repositories: createdMembers, createdAt: timestamp, updatedAt: timestamp,
    }));
  } catch (error) {
    for (const member of [...createdMembers].sort((a, b) => pathDepth(b.worktreePath) - pathDepth(a.worktreePath))) {
      await rollbackCheckout(git, member, newlyCreatedBranchRepos.has(member.repositoryPath), createdMembers.map((item) => item.worktreePath)).catch(() => undefined);
    }
    await clearTaskDirectories(realRootPath, projectPath, realProjectRoot).catch(() => undefined);
    // Publication is the final step. A pre-existing manifest with the same task ID belongs to an earlier launch.
    throw error instanceof TaskFolderError ? error : new TaskFolderError(`Failed to create task folder "${parsed.taskId}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export async function attachRepositoryToTaskFolder(request: AttachRepositoryToTaskFolderRequest, deps: TaskFoldersDeps = {}): Promise<TaskFolderManifest> {
  const { store, git, now, worktreesRootDir } = resolveDefaults(deps);
  const target = { workspacePath: request.workspacePath, workspaceIdentity: request.workspaceIdentity };
  const manifest = await loadExistingManifest(store, request.workspacePath, request.workspaceIdentity, request.taskId);
  const baseBranch = checkedBaseBranch(request.baseBranch === undefined ? manifest.baseBranch : request.baseBranch);
  await checkTaskManifest(manifest, target, worktreesRootDir);
  const realRepoPath = await realpath(resolve(request.repositoryPath)).catch(() => null);
  if (!realRepoPath || !(await pathInfo(join(realRepoPath, ".git")))?.isDirectory()) {
    throw new TaskFolderError(`Path is not an existing Git repository: ${request.repositoryPath}`);
  }
  if (manifest.repositories.some((entry) => entry.repositoryPath === realRepoPath)) {
    throw new TaskFolderError(`Repository ${realRepoPath} is already attached to task folder "${manifest.taskId}".`);
  }
  const realProjectRoot = await realpath(resolve(manifest.workspacePath)).catch(() => resolve(manifest.workspacePath));
  const candidates = await resolveProjectCandidateRepositories(store, target, realProjectRoot);
  const allowedEntry = candidates.get(realRepoPath);
  if (!allowedEntry && realRepoPath !== realProjectRoot) {
    throw new TaskFolderError(`Repository "${realRepoPath}" is not tracked by project "${manifest.projectKey}".`);
  }
  const worktreePath = mapRepositoryToWorktreePath(manifest.realRootPath, manifest.anchorPath, realRepoPath);
  if (worktreePath === manifest.realRootPath) throw new TaskFolderError("The task folder root is already in use.");
  await checkTaskDirectory(manifest.realRootPath, dirname(worktreePath));
  const occupant = await pathInfo(worktreePath);
  const oldLink = occupant?.isSymbolicLink() ? await readlink(worktreePath) : undefined;
  if (occupant && (!oldLink || oldLink !== realRepoPath || !isPathInsideOrEqual(manifest.projectPath, worktreePath) ||
    join(realProjectRoot, relative(manifest.projectPath, worktreePath)) !== realRepoPath)) {
    throw new TaskFolderError(`Target worktree path already exists at ${worktreePath}.`);
  }
  const start = await resolveRepositoryStart(git, realRepoPath, baseBranch, request.startFromOrigin);
  const timestamp = now().toISOString();
  const member: TaskFolderRepoMember = {
    name: allowedEntry?.name ?? (basename(realRepoPath) || "repository"), repositoryPath: realRepoPath,
    repositoryIdentity: resolveTaskFolderRepositoryIdentity({ projectWorkspacePath: manifest.workspacePath, projectWorkspaceIdentity: manifest.workspaceIdentity, repositoryPath: realRepoPath }),
    worktreePath, branch: manifest.branch, ...start, attachedAt: timestamp,
  };
  let created: { hadBranch: boolean } | undefined;
  if (oldLink) await unlink(worktreePath);
  try {
    created = await checkoutWorktree(git, realRepoPath, worktreePath, manifest.branch, start.baseCommit, realRepoPath);
    if (created.hadBranch) {
      const checkedCommit = await resolveCommitSha(git, worktreePath, "HEAD");
      if (!checkedCommit) throw new TaskFolderError("Could not verify the attached branch.");
      member.baseRef = manifest.branch;
      member.baseCommit = checkedCommit;
    }
    return await store.putTaskFolder({ ...manifest, repositories: [...manifest.repositories, member], updatedAt: timestamp });
  } catch (error) {
    if (created) await rollbackCheckout(git, member, !created.hadBranch, [worktreePath]).catch(() => undefined);
    if (oldLink && !(await pathInfo(worktreePath))) {
      await checkTaskDirectory(manifest.realRootPath, dirname(worktreePath));
      await symlink(oldLink, worktreePath);
    }
    throw error;
  }
}

export async function restoreMissingTaskFolderWorktrees(request: RestoreMissingTaskFolderWorktreesRequest, deps: TaskFoldersDeps = {}): Promise<RestoreMissingTaskFolderWorktreesResult> {
  const { store, git, worktreesRootDir } = resolveDefaults(deps);
  const manifest = await loadExistingManifest(store, request.workspacePath, request.workspaceIdentity, request.taskId);
  await checkTaskManifest(manifest, request, worktreesRootDir);
  const restored: string[] = [];
  const intact: string[] = [];
  for (const member of [...manifest.repositories].sort((a, b) => pathDepth(a.worktreePath) - pathDepth(b.worktreePath))) {
    await checkTaskDirectory(manifest.realRootPath, member.worktreePath);
    const state = await checkoutState(git, member);
    if (state === "present") {
      intact.push(member.worktreePath);
      continue;
    }
    if (state === "stale") await removeRegisteredCheckout(git, member);
    const startRef = (await resolveCommitSha(git, member.repositoryPath, member.baseCommit)) ?? member.baseRef;
    await checkoutWorktree(git, member.repositoryPath, member.worktreePath, member.branch, startRef, member.name);
    restored.push(member.worktreePath);
  }
  return { manifest, restored, intact };
}

export async function rewindTaskFolder(request: RewindTaskFolderRequest, deps: TaskFoldersDeps = {}): Promise<TaskFolderRewindResult> {
  const { store, git, worktreesRootDir } = resolveDefaults(deps);
  const manifest = await loadExistingManifest(store, request.workspacePath, request.workspaceIdentity, request.taskId);
  await checkTaskManifest(manifest, request, worktreesRootDir);
  const rewound: TaskFolderRewindResult["rewound"] = [];
  const skipped: TaskFolderSkippedRepo[] = [];
  const allWorktreePaths = manifest.repositories.map((m) => m.worktreePath);
  const skip = (member: TaskFolderRepoMember, reasonCode: TaskFolderSkippedRepoReason, reason: string) =>
    skipped.push({ name: member.name, repositoryPath: member.repositoryPath, worktreePath: member.worktreePath, reasonCode, reason });

  for (const member of manifest.repositories) {
    let state: Awaited<ReturnType<typeof checkoutState>>;
    try {
      await checkTaskDirectory(manifest.realRootPath, member.worktreePath);
      state = await checkoutState(git, member);
    } catch {
      skip(member, "git_error", "The task branch or checkout could not be verified. Its contents were kept.");
      continue;
    }
    if (state !== "present") {
      skip(member, "missing_worktree", `Skipped ${member.name} because its worktree checkout at ${member.worktreePath} is missing.`);
      continue;
    }
    if (await hasDirtyWorktreeChanges(git, member.worktreePath, allWorktreePaths)) {
      skip(member, "dirty_worktree", `Skipped ${member.name} because its worktree has uncommitted or untracked changes.`);
      continue;
    }
    const desiredRef = request.targetRefs?.[member.repositoryPath] ?? request.targetRefs?.[member.worktreePath] ?? member.baseCommit ?? member.baseRef;
    const targetCommit = await resolveCommitSha(git, member.worktreePath, desiredRef);
    if (!targetCommit) {
      skip(member, "missing_target_ref", `Skipped ${member.name} because target checkpoint "${desiredRef}" does not exist in this repository.`);
      continue;
    }
    const previousCommit = await resolveCommitSha(git, member.worktreePath, "HEAD");
    if (!previousCommit) {
      skip(member, "git_error", "The current commit could not be read.");
      continue;
    }
    const resetRes = await git.run({ cwd: member.worktreePath, args: ["reset", "--hard", targetCommit], trust: "internal-write" });
    if (resetRes.exitCode !== 0) {
      skip(member, "git_error", `Skipped ${member.name} because git reset failed: ${resetRes.stderr.trim() || "unknown error"}.`);
      continue;
    }
    rewound.push({ name: member.name, repositoryPath: member.repositoryPath, worktreePath: member.worktreePath, previousCommit, targetCommit });
  }
  return taskFolderRewindResultSchema.parse({ taskId: manifest.taskId, projectKey: manifest.projectKey, rewound, skipped });
}

async function withProjectLayoutLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
  const previous = projectLayoutTails.get(projectRoot) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveLock) => { release = resolveLock; });
  projectLayoutTails.set(projectRoot, current);
  await previous;
  try { return await fn(); } finally {
    release();
    if (projectLayoutTails.get(projectRoot) === current) projectLayoutTails.delete(projectRoot);
  }
}

export async function runWorktreeLayout(request: RunWorktreeLayoutRequest): Promise<RunWorktreeLayoutResult> {
  const parsedLayout = worktreeLayoutConfigSchema.parse(request.layout);
  if (!request.approval || request.approval.approved !== true) {
    throw new WorktreeLayoutApprovalError("Refused to execute worktreeLayout command: explicit Host approval (approved: true) is required.");
  }
  const parsedApproval = worktreeLayoutApprovalGrantSchema.safeParse(request.approval);
  if (!parsedApproval.success) {
    throw new WorktreeLayoutApprovalError("Refused to execute worktreeLayout command: Host approval grant is malformed.");
  }
  const expectedBuf = Buffer.from(computeWorktreeLayoutHash(parsedLayout), "utf8");
  const actualBuf = Buffer.from(parsedApproval.data.commandHash, "utf8");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new WorktreeLayoutApprovalError("Refused to execute worktreeLayout command: approval commandHash does not match the configured worktreeLayout.");
  }
  const spec = (request.phase ?? "create") === "create" ? parsedLayout.create : parsedLayout.remove;
  if (!spec) return { executed: false, exitCode: 0, stdout: "", stderr: "" };

  const baseBranch = checkedBaseBranch(request.manifest.baseBranch) ?? "";
  const realProjectRoot = await realpath(resolve(request.manifest.workspacePath));
  let resolvedExecutable = spec.executable;
  if (!isAbsolute(spec.executable) && (spec.executable.includes("/") || spec.executable.includes("\\"))) {
    resolvedExecutable = resolve(realProjectRoot, spec.executable);
    const realExec = await realpath(resolvedExecutable).catch(() => resolvedExecutable);
    if (!isPathInsideOrEqual(realProjectRoot, realExec)) {
      throw new WorktreeLayoutApprovalError(`Refused to execute worktreeLayout command: relative executable "${spec.executable}" escapes project root.`);
    }
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SCRUBBED_LAYOUT_GIT_ENV) delete childEnv[key];
  const repoLines = request.manifest.repositories.map((item) => item.repositoryPath).join("\n");
  Object.assign(childEnv, {
    ORVLET_PROJECT_ROOT: realProjectRoot, ORVLET_WORKTREE_ROOT: request.manifest.rootPath,
    ORVLET_WORKTREE_PROJECT_PATH: request.manifest.projectPath, ORVLET_WORKTREE_BRANCH: request.manifest.branch,
    ORVLET_WORKTREE_BASE: baseBranch, ORVLET_WORKTREE_REPOSITORIES: repoLines,
    T3_PROJECT_ROOT: realProjectRoot, T3_WORKTREE_ROOT: request.manifest.rootPath,
    T3_WORKTREE_PROJECT_PATH: request.manifest.projectPath, T3_WORKTREE_BRANCH: request.manifest.branch,
    T3_WORKTREE_BASE: baseBranch, T3_WORKTREE_REPOSITORIES: repoLines,
  });

  const timeoutMs = parsedLayout.timeoutMs ?? DEFAULT_LAYOUT_TIMEOUT_MS;
  return withProjectLayoutLock(realProjectRoot, () => new Promise<RunWorktreeLayoutResult>((resolvePromise, rejectPromise) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    const child = spawn(resolvedExecutable, [...spec.args], { cwd: realProjectRoot, env: childEnv, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const onChunk = (target: Buffer[]) => (chunk: Buffer) => {
      if (truncated) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_LAYOUT_OUTPUT_BYTES) {
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      target.push(chunk);
    };
    child.stdout?.on("data", onChunk(stdoutChunks));
    child.stderr?.on("data", onChunk(stderrChunks));
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new TaskFolderError(`Failed to start worktreeLayout command: ${err.message}`, { cause: err }));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) return rejectPromise(new TaskFolderError(`worktreeLayout command timed out after ${timeoutMs}ms.`));
      if (truncated) return rejectPromise(new TaskFolderError("worktreeLayout command output exceeded maximum allowed size."));
      if (code !== 0) return rejectPromise(new TaskFolderError(`worktreeLayout command exited with code ${String(code)}.`));
      resolvePromise({ executed: true, exitCode: 0, stdout, stderr });
    });
  }));
}

export function createTaskFoldersManager(deps: TaskFoldersDeps = {}) {
  const defaults = resolveDefaults(deps);
  const resolved = { ...defaults, gitCommandProvider: defaults.git };
  return {
    store: resolved.store,
    createTaskFolder: (req: TaskFolderLaunchRequest) => createTaskFolder(req, resolved),
    attachRepositoryToTaskFolder: (req: AttachRepositoryToTaskFolderRequest) => attachRepositoryToTaskFolder(req, resolved),
    restoreMissingTaskFolderWorktrees: (req: RestoreMissingTaskFolderWorktreesRequest) => restoreMissingTaskFolderWorktrees(req, resolved),
    rewindTaskFolder: (req: RewindTaskFolderRequest) => rewindTaskFolder(req, resolved),
    runWorktreeLayout: (req: RunWorktreeLayoutRequest) => runWorktreeLayout(req),
  };
}

export type TaskFoldersManager = ReturnType<typeof createTaskFoldersManager>;
