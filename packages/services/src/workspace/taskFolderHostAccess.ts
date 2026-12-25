/**
 * Host access behind the Git pane's Task folders section (specs/multi-folder-projects.md,
 * "Desktop wiring", row 3289). The Host that owns the project is the single owner of the
 * task-folder store; every request is runtime-validated before the store or Git is touched.
 */
import { createHash } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  taskFolderAttachRequestSchema,
  taskFolderCreateRequestSchema,
  taskFolderLayoutApproveRequestSchema,
  taskFolderProjectUpdateSchema,
  taskFolderRemoveRequestSchema,
  taskFolderRewindRequestSchema,
  taskFolderTargetSchema,
  taskFolderTaskTargetSchema,
  type TaskFolderEntryView,
  type TaskFolderLayoutRunView,
  type TaskFolderLayoutView,
  type TaskFolderProjectView,
  type TaskFolderRemoveResult,
  type TaskFolderTarget,
} from "@orvlet/shared/task-folder-view";
import {
  resolveTaskFolderProjectKey,
  type RestoreMissingTaskFolderWorktreesResult,
  type TaskFolderManifest,
  type TaskFolderRewindResult,
  type TrackedRepository,
} from "@orvlet/shared/task-folders";
import { parseRemoteWorkspaceIdentity } from "@orvlet/shared/remote-workspace-identity";
import { withFileLock } from "@orvlet/shared/node";
import { getOrvletDataRootDir } from "../paths.js";
import { checkTaskDirectory, checkTaskManifest, checkoutState, clearTaskDirectories, pathInfo } from "./taskFolderSafety.js";
import { createGitCommandProvider, type GitCommandProvider } from "../git/providers/gitCommandProvider.js";
import { createTaskFoldersManager, runWorktreeLayout, TaskFolderError, type TaskFoldersDeps } from "./taskFolders.js";
import { createTaskFolderLayoutApprovals, layoutGrantFor, readProjectLayout } from "./taskFolderLayout.js";
import { readMemberChanges, removeTaskFolderMember } from "./taskFolderMemberGit.js";
import { discoverProjectRepositories, inspectGitDirectoryMarker, parseCodeWorkspaceSuggestions } from "./workspaceFolderDiscovery.js";

const MAX_CODE_WORKSPACE_FILES = 8;

export interface TaskFolderHostAccessOptions extends TaskFoldersDeps {
  gitCommandProvider?: GitCommandProvider;
  /** The Host's approvals file for custom worktree layouts (tests); defaults next to the store. */
  layoutApprovalsFile?: string;
  /**
   * "remote-host" when this Host serves a desktop window on another machine (SSH or WSL workspace Host):
   * approving a layout's commands must happen on the machine itself, so approval is refused there.
   */
  layoutApprovalAuthority?: "local-host" | "remote-host";
}

const targetOf = (target: TaskFolderTarget) => ({
  workspacePath: target.workspacePath,
  ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
});

async function realOrResolved(path: string): Promise<string> {
  return realpath(resolve(path)).catch(() => resolve(path));
}

async function codeWorkspaceFiles(projectRoot: string): Promise<string[]> {
  const entries = await readdir(projectRoot, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".code-workspace"))
    .map((entry) => join(projectRoot, entry.name))
    .sort()
    .slice(0, MAX_CODE_WORKSPACE_FILES);
}

export function createTaskFolderHostAccess(options: TaskFolderHostAccessOptions = {}) {
  const git = options.gitCommandProvider ?? createGitCommandProvider();
  const manager = createTaskFoldersManager({ ...options, gitCommandProvider: git });
  const store = manager.store;
  const worktreesRoot = options.worktreesRootDir ?? join(getOrvletDataRootDir(), "worktrees");

  function checkTarget(target: TaskFolderTarget) {
    const identity = target.workspaceIdentity;
    if (!identity || identity === target.workspacePath) return;
    const remote = parseRemoteWorkspaceIdentity(identity);
    if (!remote || remote.workspacePath !== target.workspacePath || options.layoutApprovalAuthority === "local-host") {
      throw new TaskFolderError("This Host does not own the requested task-folder project.");
    }
  }

  // The store lock protects individual writes. This distinct lock covers admission and all
  // filesystem effects of one operation across window Hosts sharing the same home.
  const serialize = <T>(action: (request: unknown) => Promise<T>) => async (request: unknown) => {
    const target = taskFolderTargetSchema.strip().parse(request);
    checkTarget(target);
    const digest = createHash("sha256").update(resolveTaskFolderProjectKey(target)).digest("hex");
    await checkTaskDirectory(dirname(store.filePath), dirname(store.filePath));
    return withFileLock(`${store.filePath}.${digest}.operation`, () => action(request));
  };
  const approvals = createTaskFolderLayoutApprovals({
    filePath: options.layoutApprovalsFile ?? join(dirname(store.filePath), "task-folder-layout-approvals.json"),
  });

  /** The project's declared layout and whether this Host approved exactly it. */
  async function layoutOf(target: TaskFolderTarget) {
    const root = await realpath(target.workspacePath);
    if (root !== resolve(target.workspacePath)) {
      return { kind: "error" as const, file: target.workspacePath, message: "Open the canonical project folder to use a custom layout." };
    }
    const read = await readProjectLayout(root);
    if (read.kind !== "layout") return read;
    const approved = (await approvals.approvedHash(resolveTaskFolderProjectKey(target))) === read.commandHash;
    return { ...read, approved };
  }
  function layoutView(read: Awaited<ReturnType<typeof layoutOf>>): TaskFolderLayoutView | undefined {
    if (read.kind === "none") return undefined;
    if (read.kind === "error") return { file: read.file, error: read.message };
    return {
      file: read.file,
      create: read.layout.create,
      ...(read.layout.remove ? { remove: read.layout.remove } : {}),
      commandHash: read.commandHash,
      approved: read.approved,
    };
  }
  async function runLayoutPhase(target: TaskFolderTarget, manifest: TaskFolderManifest, phase: "create" | "remove"): Promise<TaskFolderLayoutRunView | undefined> {
    const read = await layoutOf(target);
    if (read.kind === "none") return undefined;
    if (read.kind === "error") {
      if (phase === "remove") throw new TaskFolderError(read.message);
      return { executed: false, message: `Custom worktree layout not run: ${read.message}` };
    }
    if (phase === "remove" && !read.layout.remove) return undefined;
    if (!read.approved) return { executed: false, message: "Custom worktree layout not run: it is not approved." };
    const result = await runWorktreeLayout({ layout: read.layout, phase, manifest, approval: layoutGrantFor(read.layout) });
    return { executed: result.executed, message: `Custom worktree layout ${phase} command finished (exit ${result.exitCode}).` };
  }

  async function projectChoices(target: TaskFolderTarget): Promise<{ root: string; choices: TrackedRepository[]; tracked: TrackedRepository[] }> {
    const root = await realpath(target.workspacePath);
    const marker = await inspectGitDirectoryMarker(root);
    const tracked = await store.getTrackedRepositories(targetOf(target));
    const choices = new Map<string, TrackedRepository>();
    if ((await pathInfo(join(root, ".git")))?.isDirectory() && marker.isGitRepository && !marker.isLinkedWorktree && !marker.isSubmoduleGitDir) {
      choices.set(root, { path: root, name: basename(root) || "project" });
    }
    for (const repo of tracked) {
      const real = await realOrResolved(repo.path);
      if (real !== repo.path) continue;
      const current = await inspectGitDirectoryMarker(real);
      if (!(await pathInfo(join(real, ".git")))?.isDirectory() || !current.isGitRepository || current.isLinkedWorktree || current.isSubmoduleGitDir) continue;
      if (!choices.has(real)) choices.set(real, { ...repo, path: real });
    }
    return { root, choices: [...choices.values()], tracked };
  }

  async function entryView(manifest: TaskFolderManifest, target: TaskFolderTarget): Promise<TaskFolderEntryView> {
    await checkTaskManifest(manifest, target, worktreesRoot);
    const all = manifest.repositories.map((member) => member.worktreePath);
    const readMember = async (member: TaskFolderManifest["repositories"][number]) => {
      const state = await checkTaskDirectory(manifest.realRootPath, member.worktreePath)
        .then(() => checkoutState(git, member)).catch(() => null);
      if (state !== "present") return { repositoryIdentity: member.repositoryIdentity, checkout: "missing" as const };
      const changes = await readMemberChanges(git, member, all).catch(() => undefined);
      return { repositoryIdentity: member.repositoryIdentity, checkout: "available" as const, ...(changes ? { changes } : {}) };
    };
    const members: TaskFolderEntryView["members"] = [];
    for (let i = 0; i < manifest.repositories.length; i += 4) {
      members.push(...await Promise.all(manifest.repositories.slice(i, i + 4).map(readMember)));
    }
    return { manifest, members };
  }

  async function getTaskFolders(request: unknown): Promise<TaskFolderProjectView> {
    const target = taskFolderTargetSchema.parse(request);
    checkTarget(target);
    const { root, choices, tracked } = await projectChoices(target);
    const exclusions = await store.getExclusions(targetOf(target));
    let discovery = { visitedDirectories: 0, truncated: false };
    const discovered = await discoverProjectRepositories(root, {
      exclusions,
      onStats: (stats) => { discovery = stats; },
    }).catch(() => []);
    const suggestions: TaskFolderProjectView["suggestions"] = [];
    const suggestionErrors: TaskFolderProjectView["suggestionErrors"] = [];
    for (const file of await codeWorkspaceFiles(root)) {
      try {
        suggestions.push(...await parseCodeWorkspaceSuggestions(file, { workspaceRoot: root }));
      } catch (error) {
        suggestionErrors.push({ file, message: error instanceof Error ? error.message : String(error) });
      }
    }
    const manifests = await store.listTaskFolders(targetOf(target));
    const taskFolders: TaskFolderEntryView[] = [];
    for (const manifest of manifests) taskFolders.push(await entryView(manifest, target));
    const layout = layoutView(await layoutOf(target));
    return {
      projectKey: resolveTaskFolderProjectKey(target),
      choices,
      trackedRepositories: tracked,
      exclusions,
      discovered,
      discovery,
      suggestions,
      suggestionErrors,
      taskFolders,
      ...(layout ? { layout } : {}),
    };
  }

  async function approveTaskFolderLayout(request: unknown): Promise<TaskFolderProjectView> {
    if (options.layoutApprovalAuthority !== "local-host") {
      throw new TaskFolderError("A custom worktree layout must be approved on the machine it runs on.");
    }
    const parsed = taskFolderLayoutApproveRequestSchema.safeParse(request);
    if (!parsed.success) throw new TaskFolderError("Approving a custom worktree layout needs the owner's confirmation (confirm: true) and the command hash; nothing was approved.");
    const read = await layoutOf(parsed.data);
    if (read.kind !== "layout") throw new TaskFolderError("This project has no valid custom worktree layout to approve.");
    if (read.commandHash !== parsed.data.commandHash) throw new TaskFolderError("The layout file changed after it was shown; nothing was approved. Review it again.");
    await approvals.approve(resolveTaskFolderProjectKey(parsed.data), read.commandHash);
    return getTaskFolders(targetOf(parsed.data));
  }

  async function revokeTaskFolderLayout(request: unknown): Promise<TaskFolderProjectView> {
    const target = taskFolderTargetSchema.parse(request);
    await approvals.revoke(resolveTaskFolderProjectKey(target));
    return getTaskFolders(target);
  }

  async function updateTaskFolderProject(request: unknown): Promise<TaskFolderProjectView> {
    const update = taskFolderProjectUpdateSchema.parse(request);
    const target = targetOf(update);
    if (update.action === "exclude" || update.action === "include") {
      const current = await store.getExclusions(target);
      const path = resolve(update.path);
      await store.setExclusions(target, update.action === "exclude" ? [...current, path] : current.filter((item) => resolve(item) !== path));
    } else {
      const real = await realOrResolved(update.path);
      const tracked = await store.getTrackedRepositories(target);
      if (update.action === "untrack") {
        await store.setTrackedRepositories(target, tracked.filter((repo) => resolve(repo.path) !== real && resolve(repo.path) !== resolve(update.path)));
      } else if (real !== (await realOrResolved(update.workspacePath))) {
        const marker = await inspectGitDirectoryMarker(real);
        if (!(await pathInfo(join(real, ".git")))?.isDirectory() || !marker.isGitRepository || marker.isLinkedWorktree || marker.isSubmoduleGitDir) {
          throw new TaskFolderError(`Only an existing Git repository that is not a linked worktree can be tracked: ${update.path}`);
        }
        if (!tracked.some((repo) => resolve(repo.path) === real)) {
          await store.setTrackedRepositories(target, [...tracked, { path: real, name: basename(real) || "repository", addedAt: new Date().toISOString() }]);
        }
      }
    }
    return getTaskFolders(target);
  }

  async function createTaskFolder(request: unknown): Promise<TaskFolderManifest & { layout?: TaskFolderLayoutRunView }> {
    const parsed = taskFolderCreateRequestSchema.parse(request);
    if (await store.getTaskFolder(targetOf(parsed), parsed.taskId)) throw new TaskFolderError("A task folder with this ID already exists.");
    const { choices, tracked } = await projectChoices(parsed);
    if (tracked.some((repo) => !choices.some((choice) => choice.path === repo.path))) {
      throw new TaskFolderError("A tracked repository moved or is unavailable. Review the tracked repositories before launching.");
    }
    const allowed = new Set(choices.map((choice) => choice.path));
    for (const path of [...(parsed.trackedFolders ?? []), ...(parsed.repositories ?? [])]) {
      if (!allowed.has(path) || path !== await realpath(path)) {
        throw new TaskFolderError(`Repository "${path}" is not a launch choice of this project. Add it first.`);
      }
    }
    if (parsed.trackedFolders && !parsed.repositories && choices.some((choice) => !parsed.trackedFolders!.includes(choice.path))) {
      throw new TaskFolderError("The launch choices changed. Refresh and review them before launching.");
    }
    const trackedFolders = choices.map((choice) => choice.path);
    const manifest = await manager.createTaskFolder({ ...parsed, trackedFolders });
    const layout = await runLayoutPhase(targetOf(parsed), manifest, "create").catch((error: unknown) => ({
      executed: false, message: `Custom worktree layout failed: ${error instanceof Error ? error.message : String(error)}`,
    }));
    return layout ? { ...manifest, layout } : manifest;
  }

  async function attachTaskFolderRepository(request: unknown): Promise<TaskFolderManifest> {
    const parsed = taskFolderAttachRequestSchema.parse(request);
    const { choices } = await projectChoices(parsed);
    if (!choices.some((choice) => choice.path === parsed.repositoryPath) || parsed.repositoryPath !== await realpath(parsed.repositoryPath)) {
      throw new TaskFolderError(`Repository "${parsed.repositoryPath}" is not tracked by this project.`);
    }
    return manager.attachRepositoryToTaskFolder(parsed);
  }

  async function restoreTaskFolder(request: unknown): Promise<RestoreMissingTaskFolderWorktreesResult> {
    return manager.restoreMissingTaskFolderWorktrees(taskFolderTaskTargetSchema.parse(request));
  }

  async function rewindTaskFolder(request: unknown): Promise<TaskFolderRewindResult> {
    const parsed = taskFolderRewindRequestSchema.parse(request);
    if (parsed.expectedRevision && (await store.getTaskFolder(targetOf(parsed), parsed.taskId))?.updatedAt !== parsed.expectedRevision) {
      throw new TaskFolderError("The task folder changed. Refresh and review its checkouts before rewinding.");
    }
    return manager.rewindTaskFolder(parsed);
  }

  async function removeTaskFolder(request: unknown): Promise<TaskFolderRemoveResult> {
    const parsed = taskFolderRemoveRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw new TaskFolderError("Removing a task folder needs the owner's confirmation (confirm: true); nothing was removed.");
    }
    const target = targetOf(parsed.data);
    const manifest = await store.getTaskFolder(target, parsed.data.taskId);
    if (!manifest) throw new TaskFolderError(`Task folder "${parsed.data.taskId}" was not found.`);
    if (manifest.updatedAt !== parsed.data.expectedRevision) {
      throw new TaskFolderError("The task folder changed. Refresh and review its checkouts before removing.");
    }
    await checkTaskManifest(manifest, target, worktreesRoot);
    // An approved remove command runs first. A failed command stops checkout removal.
    let layout: TaskFolderLayoutRunView | undefined;
    try {
      layout = await runLayoutPhase(target, manifest, "remove");
    } catch (error) {
      throw new TaskFolderError(`Custom worktree layout remove command failed; nothing was removed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const all = manifest.repositories.map((member) => member.worktreePath);
    const removed: string[] = [];
    const kept: TaskFolderRemoveResult["kept"] = [];
    // Deepest checkouts first, so a nested member goes before the checkout that contains it.
    const ordered = [...manifest.repositories].sort((a, b) => b.worktreePath.length - a.worktreePath.length);
    for (const member of ordered) {
      const outcome = await checkTaskDirectory(manifest.realRootPath, member.worktreePath)
        .then(() => removeTaskFolderMember(git, member, all)).catch((error: unknown) => ({
        removed: false as const,
        reason: error instanceof Error ? error.message : String(error),
      }));
      if (outcome.removed) removed.push(member.worktreePath);
      else kept.push({ worktreePath: member.worktreePath, reason: outcome.reason });
    }
    const manifestRemoved = kept.length === 0;
    if (manifestRemoved) {
      await store.deleteTaskFolder(target, manifest.taskId);
      await clearTaskDirectories(manifest.realRootPath, manifest.projectPath, await realpath(manifest.workspacePath)).catch(() => undefined);
    } else if (removed.length > 0) {
      const remaining = manifest.repositories.filter((member) => !removed.includes(member.worktreePath));
      await store.putTaskFolder({ ...manifest, repositories: remaining, updatedAt: new Date().toISOString() });
    }
    return { taskId: manifest.taskId, removed, kept, manifestRemoved, ...(layout ? { layout } : {}) };
  }

  return {
    getTaskFolders,
    updateTaskFolderProject: serialize(updateTaskFolderProject),
    createTaskFolder: serialize(createTaskFolder),
    attachTaskFolderRepository: serialize(attachTaskFolderRepository),
    restoreTaskFolder: serialize(restoreTaskFolder),
    rewindTaskFolder: serialize(rewindTaskFolder),
    removeTaskFolder: serialize(removeTaskFolder),
    approveTaskFolderLayout: serialize(approveTaskFolderLayout),
    revokeTaskFolderLayout: serialize(revokeTaskFolderLayout),
  };
}

export type TaskFolderHostAccess = ReturnType<typeof createTaskFolderHostAccess>;
