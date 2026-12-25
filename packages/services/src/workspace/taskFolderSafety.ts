// A manifest describes a checkout. It cannot authorize a different checkout at the same name.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, realpath, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isPathInsideOrEqual } from "@orvlet/shared/node";
import { parseGitFile } from "@orvlet/shared/node/hardened-git";
import {
  resolveTaskFolderProjectKey,
  resolveTaskFolderRepositoryIdentity,
  type TaskFolderManifest,
  type TaskFolderRepoMember,
  type TaskFolderWorkspaceTarget,
} from "@orvlet/shared/task-folders";
import type { GitCommandProvider } from "../git/providers/gitCommandProvider.js";
import { mapRepositoryToWorktreePath } from "./workspaceFolderDiscovery.js";

export async function pathInfo(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

/** Read a bounded, single-link file through one descriptor. A FIFO must never block a Host. */
export async function readTaskFolderFile(file: string, limit: number): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error("Unsafe or oversized task-folder file.");
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("The file changed while being read.");
    return buffer.toString("utf8", 0, offset);
  } finally {
    await handle.close();
  }
}

/** Check every existing segment. A dangling link is an occupied name, never a missing directory. */
export async function checkTaskDirectory(root: string, path: string): Promise<void> {
  if (resolve(root) !== root || resolve(path) !== path || !isPathInsideOrEqual(root, path)) {
    throw new Error("The checkout path is outside its task folder.");
  }
  let current = root;
  for (const part of ["", ...relative(root, path).split(sep)]) {
    current = join(current, part);
    const info = await pathInfo(current);
    if (!info) return;
    if (!info.isDirectory() || await realpath(current) !== current) {
      throw new Error("A task-folder directory was replaced or redirected. No checkout was changed.");
    }
  }
}

export async function checkTaskManifest(
  manifest: TaskFolderManifest,
  target: TaskFolderWorkspaceTarget,
  worktreesRootDir: string,
): Promise<void> {
  const root = manifest.realRootPath;
  const key = resolveTaskFolderProjectKey(target);
  const base = taskFolderBase(worktreesRootDir, key, manifest.anchorPath, manifest.taskId);
  if (
    manifest.projectKey !== key || resolveTaskFolderProjectKey(manifest) !== key ||
    manifest.workspacePath !== target.workspacePath || manifest.rootPath !== root ||
    (root !== base && (!root.startsWith(base) || !/^-(?:[2-9]|[1-9][0-9]|100)$/u.test(root.slice(base.length)))) ||
    manifest.projectPath !== mapRepositoryToWorktreePath(root, manifest.anchorPath, await realpath(target.workspacePath))
  ) throw new Error("The task folder does not belong to this project.");
  await checkTaskDirectory(resolve(worktreesRootDir), manifest.projectPath);
  for (const member of manifest.repositories) {
    if (member.branch !== manifest.branch ||
      member.worktreePath !== mapRepositoryToWorktreePath(root, manifest.anchorPath, member.repositoryPath) ||
      member.repositoryIdentity !== resolveTaskFolderRepositoryIdentity({
        projectWorkspacePath: manifest.workspacePath,
        projectWorkspaceIdentity: manifest.workspaceIdentity,
        repositoryPath: member.repositoryPath,
      })
    ) throw new Error("A checkout does not belong to this task folder.");
  }
}

/** Reject paths swapped since tracking and Git pointers copied from a different checkout. */
export async function checkoutState(git: GitCommandProvider, member: TaskFolderRepoMember): Promise<"present" | "missing" | "stale"> {
  const { repositoryPath, worktreePath, branch } = member;
  if (await realpath(repositoryPath) !== repositoryPath || !(await pathInfo(join(repositoryPath, ".git")))?.isDirectory()) {
    throw new Error("The source repository has moved or is no longer a primary checkout.");
  }
  const exists = await pathInfo(worktreePath);
  if (exists && (!exists.isDirectory() || await realpath(worktreePath) !== worktreePath)) {
    throw new Error("The checkout path was replaced or redirected.");
  }
  const listing = await git.run({ cwd: repositoryPath, args: ["worktree", "list", "--porcelain", "-z"], trust: "read" });
  if (listing.exitCode !== 0 || listing.outputTruncated) throw new Error("Could not verify the registered worktrees.");
  const record = listing.stdout.split("\0\0").map((item) => item.split("\0"))
    .find((fields) => fields[0] === `worktree ${worktreePath}`);
  if (!exists && !record) return "missing";
  if (!record?.includes(`branch refs/heads/${branch}`) || record.some((field) => /^locked(?: |$)/u.test(field))) {
    throw new Error("The task branch or worktree registration changed. The checkout was kept.");
  }
  if (!exists) return "stale";
  const dotGit = join(worktreePath, ".git");
  const pointer = parseGitFile(await readTaskFolderFile(dotGit, 8192));
  const gitdir = pointer && resolve(worktreePath, pointer);
  if (!gitdir || dirname(gitdir) !== join(repositoryPath, ".git", "worktrees") || await realpath(gitdir) !== gitdir ||
    resolve(gitdir, (await readTaskFolderFile(join(gitdir, "gitdir"), 8192)).trim()) !== dotGit ||
    resolve(gitdir, (await readTaskFolderFile(join(gitdir, "commondir"), 8192)).trim()) !== join(repositoryPath, ".git")) {
    throw new Error("The checkout no longer points to its registered repository.");
  }
  return "present";
}

/** Only remove the named registration. Git's repository-wide prune could forget other users' missing checkouts. */
export async function removeRegisteredCheckout(git: GitCommandProvider, member: TaskFolderRepoMember) {
  const result = await git.run({
    cwd: member.repositoryPath, args: ["worktree", "remove", "--", member.worktreePath], trust: "internal-write",
  });
  if (result.exitCode !== 0) throw new Error("Git refused to remove this checkout.");
}

/** Empty directories and links to their exact wrapper entries only. Never walk a link. */
export async function clearTaskDirectories(root: string, projectPath: string, projectSource: string): Promise<void> {
  async function clear(dir: string): Promise<void> {
    await checkTaskDirectory(root, dir);
    if (await pathInfo(join(dir, ".git"))) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) await clear(child);
      else if (entry.isSymbolicLink() && isPathInsideOrEqual(projectPath, child)) {
        const expected = join(projectSource, relative(projectPath, child));
        if (await readlink(child) === expected) await unlink(child);
      }
    }
    await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
    });
  }
  if (await pathInfo(root)) await clear(root);
}

function taskFolderBase(worktreesRootDir: string, projectKey: string, anchorPath: string, taskId: string) {
  const digest = createHash("sha256").update(`${projectKey}\0${anchorPath}\0${taskId}`).digest("hex").slice(0, 12);
  const slug = (basename(anchorPath) || "workspace").replace(/[^A-Za-z0-9._-]+/gu, "-").slice(0, 32);
  const safeTask = taskId.replace(/[^A-Za-z0-9._-]+/gu, "-").slice(0, 32);
  const parentDir = join(resolve(worktreesRootDir), "task-folders", slug);
  return join(parentDir, `${safeTask}-${digest}`);
}

export async function allocateTaskFolderRoot(worktreesRootDir: string, projectKey: string, anchorPath: string, taskId: string): Promise<string> {
  const base = taskFolderBase(worktreesRootDir, projectKey, anchorPath, taskId);
  const parentDir = dirname(base);
  await checkTaskDirectory(resolve(worktreesRootDir), parentDir);
  await mkdir(parentDir, { recursive: true });
  await checkTaskDirectory(resolve(worktreesRootDir), parentDir);
  for (let suffix = 1; suffix <= 100; suffix += 1) {
    const candidate = suffix === 1 ? base : `${base}-${suffix}`;
    try {
      await mkdir(candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`Could not allocate a unique task folder directory under ${parentDir}.`);
}
