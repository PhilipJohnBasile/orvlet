// Host helpers of the app control tools (specs/app-control-tools.md, "Host helpers"). Both run on the
// Host that runs the task and report what really happened: a failed scan or Git command is a
// failure, never a success with made-up numbers.
import { homedir } from "node:os";
import { posix } from "node:path";
import { stat } from "node:fs/promises";
import type { OrvletAppControlResponse, StorageRootUsage } from "@orvlet/shared";
import { createGitCommandProvider, type GitCommandProvider } from "#src/git/providers/gitCommandProvider.js";
import { getDataBaseDir } from "#src/paths.js";
import { normalizeProjectFolderPath } from "@orvlet/shared/project-folders";
import {
  ProjectFoldersRequestError,
  createProjectFoldersSettingsAccess,
  type ProjectFoldersSettingsAccess,
} from "#src/system/projectFoldersSettings.js";
import { runStorageScan } from "#src/storage/adapters/inProcessScanRunner.js";
import { resolveStorageRoots } from "#src/storage/adapters/rootsResolver.js";

/** A storage scan stops after this long and reports what it counted, marked incomplete. */
export const STORAGE_USAGE_SCAN_TIMEOUT_MS = 20_000;
const GIT_TIMEOUT_MS = 15_000;

export function projectNameOf(workspacePath: string): string {
  return posix.basename(workspacePath.replace(/\/+$/, "")) || workspacePath;
}

/** Resolves a model-given path inside the workspace root, or null when it leaves the root. */
export function resolveWorkspaceFilePath(workspacePath: string, requested: string): string | null {
  const root = posix.normalize(workspacePath).replace(/\/+$/, "") || "/";
  const trimmed = requested.trim();
  if (!trimmed || trimmed.includes("\u0000")) return null;
  const resolved = posix.normalize(posix.isAbsolute(trimmed) ? trimmed : posix.join(root, trimmed));
  if (resolved === root) return null;
  return resolved.startsWith(root === "/" ? "/" : `${root}/`) ? resolved : null;
}

export async function appControlPathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const size = bytes / 1024 ** i;
  return `${size.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export interface StorageUsageOptions {
  homeDir?: string;
  dataBaseDir?: string;
  timeoutMs?: number;
}

/** Scans Orvlet's data roots (the same scan as Resource Manager → Storage) and summarizes them. */
export async function handleStorageUsage(options: StorageUsageOptions = {}): Promise<OrvletAppControlResponse> {
  const roots = resolveStorageRoots({
    homeDir: options.homeDir ?? homedir(),
    dataBaseDir: options.dataBaseDir ?? getDataBaseDir(),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? STORAGE_USAGE_SCAN_TIMEOUT_MS);
  let latest: StorageRootUsage[] = [];
  let complete = true;
  try {
    const result = await runStorageScan({
      roots,
      signal: controller.signal,
      onProgress: (progress) => {
        latest = progress.roots;
      },
    });
    latest = result.roots;
  } catch (error) {
    if (!controller.signal.aborted) {
      return { ok: false, code: "failed", message: `The storage scan failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    complete = false;
  } finally {
    clearTimeout(timer);
  }
  if (latest.length === 0) {
    return { ok: false, code: "failed", message: "The storage scan found no Orvlet data folder." };
  }
  const storage: Record<string, string | number> = {};
  const lines: string[] = [complete ? "Orvlet storage use:" : "Orvlet storage use (the scan took too long; totals so far):"];
  for (const root of latest) {
    storage[`${root.id}.path`] = root.path;
    storage[`${root.id}.total`] = formatBytes(root.bytes);
    lines.push(`${root.path}: ${formatBytes(root.bytes)} in ${root.fileCount} file(s)`);
    for (const category of [...root.categories].sort((a, b) => b.bytes - a.bytes)) {
      if (category.bytes <= 0) continue;
      storage[`${root.id}.${category.id}`] = formatBytes(category.bytes);
      lines.push(`  ${category.id}: ${formatBytes(category.bytes)}`);
    }
    if (root.volume) {
      storage[`${root.id}.diskFree`] = formatBytes(root.volume.freeBytes);
      lines.push(`  free on its disk: ${formatBytes(root.volume.freeBytes)} of ${formatBytes(root.volume.totalBytes)}`);
    }
  }
  if (!complete) storage.complete = "no";
  return { ok: true, message: lines.join("\n"), storage };
}

export interface CleanWorktreeItem {
  path: string;
  branch?: string;
  status?: string;
}

function parseWorktreeList(stdout: string, workspacePath: string): CleanWorktreeItem[] {
  const items: CleanWorktreeItem[] = [];
  for (const chunk of stdout.split(/\n\n+/)) {
    let path = "";
    let branch = "";
    let status = "active";
    for (const line of chunk.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9).trim();
      else if (line.startsWith("branch ")) branch = line.slice(7).replace("refs/heads/", "").trim();
      else if (line.startsWith("prunable")) status = "prunable";
      else if (line.startsWith("locked") && status !== "prunable") status = "locked";
    }
    if (path && path !== workspacePath) items.push({ path, ...(branch ? { branch } : {}), status });
  }
  return items;
}

/** "Removing worktrees/x: gitdir file points to non-existent location" → "x (gitdir file points …)". */
function parsePruneLines(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("Removing "))
    .map((line) => line.replace(/^Removing\s+/, ""));
}

/**
 * Lists the secondary worktrees of the project and the stale records the worktree prune command
 * would remove (dry run), or prunes them. Pruning removes only Git's records of worktrees whose
 * folder no longer exists; it never deletes a folder or a branch.
 */
export async function handleCleanWorktrees(
  workspacePath: string,
  options: { dryRun: boolean; olderThanDays?: number; git?: GitCommandProvider },
): Promise<OrvletAppControlResponse> {
  const git = options.git ?? createGitCommandProvider();
  const run = (args: string[]) => git.run({ cwd: workspacePath, args, timeoutMs: GIT_TIMEOUT_MS, trust: "internal-write" });
  let inside;
  try {
    inside = await run(["rev-parse", "--is-inside-work-tree"]);
  } catch (error) {
    return { ok: false, code: "failed", message: `Git could not run: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return { ok: false, code: "refused", message: "This project is not a Git repository, so it has no worktrees." };
  }
  const list = await run(["worktree", "list", "--porcelain"]);
  if (list.exitCode !== 0) {
    return { ok: false, code: "failed", message: `Listing worktrees failed: ${list.stderr.trim() || `exit ${list.exitCode}`}` };
  }
  const worktrees = parseWorktreeList(list.stdout, workspacePath);
  const expire = options.olderThanDays !== undefined ? [`--expire=${options.olderThanDays}.days.ago`] : [];
  const pruneArgs = ["worktree", "prune", "--verbose", ...expire];
  const preview = await run([...pruneArgs, "--dry-run"]);
  if (preview.exitCode !== 0) {
    return { ok: false, code: "failed", message: `Checking stale worktrees failed: ${preview.stderr.trim() || `exit ${preview.exitCode}`}` };
  }
  const stale = parsePruneLines(`${preview.stdout}\n${preview.stderr}`);
  const summary = `${worktrees.length} secondary worktree(s): ${worktrees.filter((w) => w.status === "active").length} active, ${worktrees.filter((w) => w.status === "locked").length} locked, ${worktrees.filter((w) => w.status === "prunable").length} prunable.`;
  if (options.dryRun || stale.length === 0) {
    const message = stale.length === 0
      ? `${summary} No stale worktree records to prune.`
      : `${summary} Dry run: pruning would remove ${stale.length} stale record(s):\n${stale.map((line) => `- ${line}`).join("\n")}\nNothing was changed.`;
    return { ok: true, message, worktrees };
  }
  const pruned = await run(pruneArgs);
  if (pruned.exitCode !== 0) {
    return { ok: false, code: "failed", message: `Pruning worktree records failed: ${pruned.stderr.trim() || `exit ${pruned.exitCode}`}` };
  }
  const removed = parsePruneLines(`${pruned.stdout}\n${pruned.stderr}`);
  const after = await run(["worktree", "list", "--porcelain"]);
  const remaining = after.exitCode === 0 ? parseWorktreeList(after.stdout, workspacePath) : worktrees;
  return {
    ok: true,
    message: `Pruned ${removed.length} stale worktree record(s):\n${removed.map((line) => `- ${line}`).join("\n")}\nNo folder or branch was deleted. ${remaining.length} secondary worktree(s) remain.`,
    worktrees: remaining,
  };
}

/**
 * Adds a folder to the project's additional folders after the user approved it (specs/app-control-tools.md,
 * "Folders and branches"), through the same writer as Settings → Project folders, which checks every
 * folder rule and writes nothing on a refusal.
 */
export async function handleAddProjectFolder(
  workspace: { workspacePath: string; workspaceIdentity?: string },
  path: string,
  options: { access?: ProjectFoldersSettingsAccess } = {},
): Promise<OrvletAppControlResponse> {
  const access = options.access ?? createProjectFoldersSettingsAccess();
  const scope = {
    workspacePath: workspace.workspacePath,
    ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
  };
  const folder = normalizeProjectFolderPath(path);
  if (!folder) return { ok: false, code: "refused", message: `${path}: the folder must be an absolute path.` };
  const current = await access.get(scope);
  if (current.error) {
    return { ok: false, code: "failed", message: `${current.error} Fix or remove ${current.filePath}, then try again.` };
  }
  const existing = current.folders.map((entry) => entry.path);
  if (existing.includes(folder)) {
    return { ok: true, message: `${folder} is already one of this project's folders.` };
  }
  try {
    const view = await access.set({ ...scope, folders: [...existing, folder] });
    const added = view.folders.find((entry) => entry.path === folder);
    return {
      ok: true,
      message: `Added ${folder} to this project's folders${added?.problem ? ` (not used now: ${added.problem})` : ""}. File tools and commands may now read and change files there; the user can remove it in Settings → Project folders.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: error instanceof ProjectFoldersRequestError ? "refused" : "failed", message };
  }
}

/** Creates (and by default checks out) a new branch after the user approved its name. Nothing is pushed. */
export async function handleCreateBranch(
  workspacePath: string,
  options: { name: string; switch: boolean; git?: GitCommandProvider },
): Promise<OrvletAppControlResponse> {
  const git = options.git ?? createGitCommandProvider();
  const run = (args: string[]) => git.run({ cwd: workspacePath, args, timeoutMs: GIT_TIMEOUT_MS, trust: "internal-write" });
  const name = options.name.trim();
  let inside;
  try {
    inside = await run(["rev-parse", "--is-inside-work-tree"]);
  } catch (error) {
    return { ok: false, code: "failed", message: `Git could not run: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return { ok: false, code: "refused", message: "This project is not a Git repository." };
  }
  const checked = name.startsWith("-") ? null : await run(["check-ref-format", "--branch", name]);
  if (!checked || checked.exitCode !== 0) {
    return { ok: false, code: "refused", message: `"${name}" is not a valid branch name.` };
  }
  const branch = checked.stdout.trim() || name;
  const exists = await run(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (exists.exitCode === 0) {
    return { ok: false, code: "refused", message: `The branch ${branch} already exists.` };
  }
  const head = await run(["rev-parse", "--abbrev-ref", "HEAD"]);
  const previous = head.exitCode === 0 ? head.stdout.trim() : "";
  const created = await run(options.switch ? ["switch", "-c", branch] : ["branch", branch]);
  if (created.exitCode !== 0) {
    return { ok: false, code: "failed", message: `Creating the branch ${branch} failed: ${created.stderr.trim() || `exit ${created.exitCode}`}` };
  }
  const from = previous && previous !== "HEAD" ? ` from ${previous}` : "";
  return {
    ok: true,
    message: options.switch
      ? `Created the branch ${branch}${from} and switched to it. Uncommitted changes stay in the working tree. Nothing was pushed.`
      : `Created the branch ${branch}${from}. The checked-out branch is unchanged. Nothing was pushed.`,
  };
}
