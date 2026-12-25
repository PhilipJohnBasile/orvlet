/**
 * Per-member Git reads and the owner-confirmed removal of one task-folder member
 * (specs/multi-folder-projects.md, "Desktop wiring", row 3289). Argument arrays only, no shell,
 * never `--force`.
 */
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { GitChangeKind, GitChangeSectionId, GitFileChange } from "@orvlet/shared";
import type { TaskFolderRepoMember } from "@orvlet/shared/task-folders";
import { isPathInsideOrEqual } from "@orvlet/shared/node";
import type { GitCommandProvider } from "../git/providers/gitCommandProvider.js";
import { checkoutState, pathInfo, removeRegisteredCheckout } from "./taskFolderSafety.js";

const MAX_CHANGES_PER_MEMBER = 500;
const MAX_UNTRACKED_LINE_COUNT_BYTES = 1024 * 1024;

interface StatusEntry {
  x: string;
  y: string;
  path: string;
}

function parsePorcelainZ(stdout: string): StatusEntry[] {
  const tokens = stdout.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i]!;
    if (record.length < 4) continue;
    const x = record[0]!;
    const y = record[1]!;
    entries.push({ x, y, path: record.slice(3) });
    if (x === "R" || x === "C") i += 1;
  }
  return entries;
}

function parseNumstatZ(stdout: string): Map<string, { added: number; removed: number }> {
  const counts = new Map<string, { added: number; removed: number }>();
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const head = tokens[i]!;
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/su.exec(head);
    if (!match) continue;
    let path = match[3]!;
    if (path === "") {
      // A rename: the old and new paths follow as separate NUL-terminated fields.
      path = tokens[i + 2] ?? "";
      i += 2;
    }
    if (!path) continue;
    counts.set(path, {
      added: match[1] === "-" ? 0 : Number(match[1]),
      removed: match[2] === "-" ? 0 : Number(match[2]),
    });
  }
  return counts;
}

async function countFileLines(filePath: string): Promise<number> {
  if (await realpath(filePath).catch(() => null) !== filePath) return 0;
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return 0;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) return 0;
    const buffer = Buffer.alloc(Math.min(MAX_UNTRACKED_LINE_COUNT_BYTES, info.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === 0) return 0;
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) return 0;
    let lines = 0;
    for (const byte of slice) if (byte === 10) lines += 1;
    return slice[bytesRead - 1] === 10 ? lines : lines + 1;
  } finally {
    await handle.close();
  }
}

function kindOf(entry: StatusEntry): GitChangeKind {
  const codes = `${entry.x}${entry.y}`;
  if (codes === "??" || codes.includes("A")) return "added";
  if (codes.includes("D")) return "deleted";
  if (codes.includes("R")) return "renamed";
  return "modified";
}

function sectionOf(entry: StatusEntry): GitChangeSectionId {
  if (entry.x === "?" && entry.y === "?") return "untracked";
  return entry.x !== " " && entry.y === " " ? "staged" : "unstaged";
}

/** Paths of other members nested inside `worktreePath`, relative and in POSIX form. */
export function nestedMemberPrefixes(worktreePath: string, allWorktreePaths: readonly string[]): string[] {
  return allWorktreePaths
    .filter((other) => other !== worktreePath && isPathInsideOrEqual(worktreePath, other))
    .map((other) => relative(worktreePath, other).split(sep).join("/"));
}

const insideNested = (entryPath: string, prefixes: readonly string[]) =>
  prefixes.some((prefix) => entryPath === prefix || entryPath.startsWith(`${prefix}/`) || `${entryPath}`.replace(/\/+$/u, "") === prefix);

/**
 * The uncommitted changes of one member checkout, or `undefined` when Git could not read them.
 * Other members nested inside this checkout are not changes of this one.
 */
export async function readMemberChanges(
  git: GitCommandProvider,
  member: TaskFolderRepoMember,
  allWorktreePaths: readonly string[],
): Promise<GitFileChange[] | undefined> {
  const cwd = member.worktreePath;
  const status = await git.run({ cwd, args: ["status", "--porcelain=v1", "-z", "--untracked-files=all"], trust: "read" });
  if (status.exitCode !== 0 || status.outputTruncated) return undefined;
  const numstat = await git.run({ cwd, args: ["diff", "--numstat", "-z", "HEAD"], trust: "read" });
  const counts = numstat.exitCode === 0 ? parseNumstatZ(numstat.stdout) : new Map<string, { added: number; removed: number }>();
  const prefixes = nestedMemberPrefixes(cwd, allWorktreePaths);
  const changes: GitFileChange[] = [];
  for (const entry of parsePorcelainZ(status.stdout)) {
    if (changes.length >= MAX_CHANGES_PER_MEMBER) break;
    if (insideNested(entry.path.replace(/\/+$/u, ""), prefixes)) continue;
    const section = sectionOf(entry);
    const absolute = join(cwd, entry.path);
    if (!isPathInsideOrEqual(cwd, absolute)) continue;
    const count = section === "untracked"
      ? { added: await countFileLines(absolute), removed: 0 }
      : counts.get(entry.path) ?? { added: 0, removed: 0 };
    changes.push({
      path: absolute,
      repoRelativePath: entry.path,
      workspaceRelativePath: entry.path,
      x: entry.x,
      y: entry.y,
      kind: kindOf(entry),
      section,
      added: count.added,
      removed: count.removed,
      isStaged: section === "staged",
      isUntracked: section === "untracked",
      isConflicted: entry.x === "U" || entry.y === "U" || `${entry.x}${entry.y}` === "AA" || `${entry.x}${entry.y}` === "DD",
    });
  }
  return changes;
}

export type MemberRemoval = { removed: true } | { removed: false; reason: string };

/**
 * Removes one member checkout after re-checking it. Kept (with a reason) when it has any
 * uncommitted, untracked or ignored entry of its own, is not a registered linked worktree of its
 * repository, or Git refuses. A missing checkout only has its stale metadata pruned.
 */
export async function removeTaskFolderMember(
  git: GitCommandProvider,
  member: TaskFolderRepoMember,
  allWorktreePaths: readonly string[],
): Promise<MemberRemoval> {
  const state = await checkoutState(git, member);
  if (state === "missing") return { removed: true };
  if (state === "stale") {
    await removeRegisteredCheckout(git, member);
    return { removed: true };
  }
  for (const prefix of nestedMemberPrefixes(member.worktreePath, allWorktreePaths)) {
    if (await pathInfo(join(member.worktreePath, prefix))) {
      return { removed: false, reason: "A nested checkout was kept, so its parent was kept too." };
    }
  }
  const status = await git.run({
    cwd: member.worktreePath,
    args: ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"],
    trust: "read",
  });
  if (status.exitCode !== 0 || status.outputTruncated) return { removed: false, reason: "Its status could not be read, so it was kept." };
  const own = parsePorcelainZ(status.stdout);
  if (status.stdout.length > 0) {
    return { removed: false, reason: `It has ${own.length} local ${own.length === 1 ? "entry" : "entries"}, so it was kept.` };
  }
  await removeRegisteredCheckout(git, member);
  return { removed: true };
}

export async function hasDirtyWorktreeChanges(git: GitCommandProvider, worktreePath: string, siblingWorktrees: readonly string[]): Promise<boolean> {
  // A reset can overwrite ignored entries and nested checkouts, even when Git hides them from normal status.
  if (siblingWorktrees.some((other) => other !== worktreePath && isPathInsideOrEqual(worktreePath, other))) return true;
  const status = await git.run({ cwd: worktreePath, args: ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], trust: "read" });
  return status.exitCode !== 0 || status.outputTruncated || status.stdout.length > 0;
}

export async function rollbackCheckout(git: GitCommandProvider, member: TaskFolderRepoMember, createdBranch: boolean, paths: string[]) {
  const outcome = await removeTaskFolderMember(git, member, paths);
  if (!outcome.removed || !createdBranch) return;
  await rollbackReservation(git, member.repositoryPath, member.branch, member.baseCommit);
}

async function rollbackReservation(git: GitCommandProvider, cwd: string, branch: string, commit: string) {
  const refs = await git.run({ cwd, args: ["worktree", "list", "--porcelain", "-z"], trust: "read" });
  if (refs.exitCode !== 0 || refs.outputTruncated || refs.stdout.split("\0").includes(`branch refs/heads/${branch}`)) return;
  await git.run({ cwd, args: ["update-ref", "--no-deref", "-d", "--", `refs/heads/${branch}`, commit], trust: "internal-write" });
}

export async function addTaskCheckout(git: GitCommandProvider, cwd: string, worktree: string, branch: string, newCommit?: string) {
  // Git worktree add -b can leave the new branch behind even if checkout fails.
  if (newCommit) {
    const args = ["update-ref", "--no-deref", "--", `refs/heads/${branch}`, newCommit, ""];
    const reserved = await git.run({ cwd, args, trust: "internal-write" });
    if (reserved.exitCode !== 0) throw new Error("Could not reserve the task branch.");
  }
  try {
    const result = await git.run({ cwd, args: ["worktree", "add", "--", worktree, branch], trust: "internal-write" });
    if (result.exitCode !== 0) throw new Error("Git refused to add this worktree.");
  } catch (error) {
    if (newCommit) await rollbackReservation(git, cwd, branch, newCommit).catch(() => undefined);
    throw error;
  }
}

export async function listLocalBranches(git: GitCommandProvider, cwd: string): Promise<string[]> {
  const res = await git.run({ cwd, args: ["for-each-ref", "--format=%(refname:short)", "refs/heads"], trust: "read" });
  if (res.exitCode !== 0 || res.outputTruncated) throw new Error(`Failed to list branches in ${cwd}: ${res.stderr.trim() || "git failed"}`);
  return res.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
}
