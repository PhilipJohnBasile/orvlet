// Which managed worktrees may be offered for cleanup (specs/worktrees.md, "Cleaning up old worktrees").
// Read-only: removal goes through the normal Remove path after the user confirmed the list.
import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type {
  GitWorktreeCleanupCandidate,
  GitWorktreeCleanupKept,
  GitWorktreeCleanupListResult,
  GitWorktreeMetadata,
} from "@orvlet/shared";
import type { WorktreeGitRunner } from "./worktreeCarry.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Most directory entries visited when measuring one worktree; a larger folder reports null instead of stalling the list. */
const SIZE_SCAN_ENTRY_LIMIT = 200_000;

/** Disk space of a folder in bytes (files counted by their apparent size, links not followed), or null past the scan limit. */
export async function measureDirectoryBytes(root: string): Promise<number | null> {
  let total = 0;
  let visited = 0;
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > SIZE_SCAN_ENTRY_LIMIT) return null;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) total += (await lstat(path).catch(() => null))?.size ?? 0;
    }
  }
  return total;
}

export interface CleanupWorktreeInput {
  path: string;
  head: string | null;
  branch: string | null;
  isMain: boolean;
  locked: boolean;
  prunable: boolean;
  isManaged: boolean;
  isCurrent: boolean;
  metadata: GitWorktreeMetadata | null;
}

export interface CleanupEvaluationInput {
  /** Check one removal against all the repository's managed branches. */
  onlyPath?: string;
  run: WorktreeGitRunner;
  repoRoot: string;
  worktrees: CleanupWorktreeInput[];
  olderThanDays: number;
  excludePaths: ReadonlySet<string>;
  now: Date;
  /** An unchanged worktree is a candidate whatever its age (automatic cleanup, row 3053). */
  ignoreAge?: boolean;
  /** Which local files keep a worktree; default `all` (any untracked or ignored file). */
  protectLocalFiles?: "all" | "untracked" | "none";
  /** Worktree path to the head and label of a merged pull request that proves its commits are safe. */
  verifiedMerged?: ReadonlyMap<string, { headSha: string; label: string }>;
}

/** Never transfer a cleanup selection to the target of a link, including a link in a parent folder. */
export async function cleanupDirectoryIdentity(path: string): Promise<string | null> {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isDirectory() || (await realpath(path)) !== path) return null;
    return [info.dev, info.ino, info.birthtimeNs].join(":");
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

async function operationInProgress(run: WorktreeGitRunner, path: string): Promise<boolean> {
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "rebase-merge", "rebase-apply"]) {
    const result = await run(path, ["rev-parse", "--path-format=absolute", "--git-path", name]);
    if (result.exitCode === 0 && (await exists(result.stdout.trim()))) return true;
  }
  return false;
}

async function countChangedEntries(
  run: WorktreeGitRunner,
  path: string,
): Promise<{ tracked: number; untracked: number; ignored: number } | null> {
  const status = await run(path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching"]);
  if (status.exitCode !== 0) return null;
  const entries = status.stdout.split("\0").filter((entry) => /^[ MADRCU?!T]{2} /u.test(entry));
  const ignored = entries.filter((entry) => entry.startsWith("!! ")).length;
  const untracked = entries.filter((entry) => entry.startsWith("?? ")).length;
  return { tracked: entries.length - ignored - untracked, untracked, ignored };
}

/** The remote default branch, else a local main or master; null when none exists. */
async function defaultBranchRef(run: WorktreeGitRunner, repoRoot: string): Promise<string | null> {
  const remote = await run(repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (remote.exitCode === 0 && remote.stdout.trim()) return remote.stdout.trim();
  for (const name of ["main", "master"]) {
    const local = await run(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
    if (local.exitCode === 0) return name;
  }
  return null;
}

function shortRef(ref: string): string {
  return ref.replace(/^refs\/heads\//u, "").replace(/^refs\/remotes\//u, "");
}

/**
 * Finds a ref other than the worktree's own branch (and other managed worktrees' branches) that
 * already contains `commit`, or null. The parent checkout's HEAD counts even when detached.
 */
async function findContainingRef(
  input: CleanupEvaluationInput,
  commit: string,
  ownBranch: string | null,
  managedBranches: ReadonlySet<string>,
  parentRepoRoot: string | null,
): Promise<string | null> {
  const refs = await input.run(input.repoRoot, [
    "for-each-ref",
    "--contains",
    commit,
    "--format=%(refname)",
    "refs/heads/",
    "refs/remotes/",
  ]);
  if (refs.exitCode === 0) {
    for (const ref of refs.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
      if (ref.startsWith("refs/heads/")) {
        const name = ref.slice("refs/heads/".length);
        if (name === ownBranch || managedBranches.has(name)) continue;
        return shortRef(ref);
      }
      if (ref.startsWith("refs/remotes/")) {
        const rest = ref.slice("refs/remotes/".length);
        const slash = rest.indexOf("/");
        const name = slash < 0 ? rest : rest.slice(slash + 1);
        if (name === "HEAD" || name === ownBranch || managedBranches.has(name)) continue;
        return shortRef(ref);
      }
    }
  }
  if (parentRepoRoot && (await exists(parentRepoRoot))) {
    const parentHead = await input.run(parentRepoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const head = parentHead.stdout.trim();
    if (parentHead.exitCode === 0 && head) {
      const ancestor = await input.run(input.repoRoot, ["merge-base", "--is-ancestor", commit, head]);
      if (ancestor.exitCode === 0) return "the local checkout";
    }
  }
  return null;
}

export async function evaluateWorktreeCleanup(input: CleanupEvaluationInput): Promise<GitWorktreeCleanupListResult> {
  const candidates: GitWorktreeCleanupCandidate[] = [];
  const kept: GitWorktreeCleanupKept[] = [];
  const managedBranches = new Set(
    input.worktrees.filter((entry) => entry.isManaged).map((entry) => entry.metadata?.branch ?? entry.branch).filter(
      (branch): branch is string => Boolean(branch),
    ),
  );
  const defaultRef = await defaultBranchRef(input.run, input.repoRoot);
  for (const entry of input.worktrees) {
    if (entry.isMain || !entry.isManaged || (input.onlyPath !== undefined && input.onlyPath !== entry.path)) continue;
    const keep = (reason: string) => kept.push({ path: entry.path, branch: entry.branch, reason });
    if (entry.prunable || !(await exists(entry.path))) {
      keep("The worktree folder is missing. Use Clean up to remove its record.");
      continue;
    }
    if (entry.metadata?.permanent === true) {
      keep("This is a permanent worktree. Remove it yourself when you no longer need it.");
      continue;
    }
    if (entry.isCurrent) {
      keep("This is the checkout you are working in.");
      continue;
    }
    if (input.excludePaths.has(entry.path)) {
      keep("A live task is using this worktree.");
      continue;
    }
    if (entry.locked) {
      keep("The worktree is locked.");
      continue;
    }
    if (!entry.metadata || !entry.head) {
      keep("Orvlet has no record of where this worktree started.");
      continue;
    }
    const identity = await cleanupDirectoryIdentity(entry.path);
    if (!identity) {
      keep("The worktree folder changed or could not be verified.");
      continue;
    }
    if (await operationInProgress(input.run, entry.path)) {
      keep("A merge, rebase or cherry-pick is in progress in this worktree.");
      continue;
    }
    const changed = await countChangedEntries(input.run, entry.path);
    if (changed === null) {
      keep("Git could not read this worktree's status.");
      continue;
    }
    const protect = input.protectLocalFiles ?? "all";
    const protectedUntracked = protect === "none" ? 0 : changed.untracked;
    const protectedIgnored = protect === "all" ? changed.ignored : 0;
    if (changed.tracked > 0 || protectedUntracked > 0 || protectedIgnored > 0) {
      const details = [
        ...(changed.tracked + protectedUntracked > 0 ? [`${changed.tracked + protectedUntracked} uncommitted or untracked`] : []),
        ...(protectedIgnored > 0 ? [`${protectedIgnored} ignored`] : []),
      ];
      keep(`It has ${details.join(" and ")} Git ${changed.tracked + protectedUntracked + protectedIgnored === 1 ? "path" : "paths"}.`);
      continue;
    }
    const ownBranch = entry.branch ?? entry.metadata.branch;
    const containedIn = await findContainingRef(
      input,
      entry.head,
      ownBranch,
      new Set([...managedBranches].filter((branch) => branch !== ownBranch)),
      entry.metadata.parentRepoRoot,
    );
    const unchanged = entry.head === entry.metadata.baseCommit;
    const verified = input.verifiedMerged?.get(entry.path);
    const proven = !containedIn && verified !== undefined && verified.headSha === entry.head ? verified.label : null;
    if (!containedIn && !proven) {
      kept.push({
        path: entry.path,
        branch: entry.branch,
        reason: unchanged ? "Its base commit is not on any other branch." : "It has commits that are not on any other branch.",
        ...(entry.head && !unchanged ? { unmergedHeadSha: entry.head } : {}),
      });
      continue;
    }
    const createdMs = Date.parse(entry.metadata.createdAt);
    if (unchanged) {
      const ageDays = Number.isFinite(createdMs) ? (input.now.getTime() - createdMs) / DAY_MS : 0;
      if (!input.ignoreAge && ageDays < input.olderThanDays) {
        keep(`It has no new commits and was created less than ${input.olderThanDays} ${input.olderThanDays === 1 ? "day" : "days"} ago.`);
        continue;
      }
    }
    const ahead = defaultRef
      ? await input.run(input.repoRoot, ["rev-list", "--count", `${defaultRef}..${entry.head}`])
      : null;
    const sizeBytes = input.onlyPath ? null : await measureDirectoryBytes(entry.path);
    if ((await cleanupDirectoryIdentity(entry.path)) !== identity) {
      keep("The worktree folder changed during the check.");
      continue;
    }
    const reviewStamp = createHash("sha256").update(JSON.stringify([
      input.repoRoot, entry.path, identity, entry.branch, entry.head, entry.metadata.taskId,
      entry.metadata.createdAt, entry.metadata.branch, entry.metadata.baseCommit, entry.metadata.retention?.lastOpenedAt,
    ])).digest("hex");
    candidates.push({
      reviewStamp,
      path: entry.path,
      branch: entry.branch,
      reason: unchanged ? "unchanged" : "merged",
      containedIn: containedIn ?? proven ?? "",
      createdAt: entry.metadata.createdAt ?? null,
      sizeBytes,
      headSha: entry.head,
      lastOpenedAt: entry.metadata.retention?.lastOpenedAt ?? null,
      commitsAheadOfDefault: ahead && ahead.exitCode === 0 ? Number.parseInt(ahead.stdout.trim(), 10) : null,
    });
  }
  // Largest first, then oldest first, so the biggest, oldest folders lead the list.
  candidates.sort(
    (left, right) =>
      (right.sizeBytes ?? -1) - (left.sizeBytes ?? -1) ||
      (Date.parse(left.createdAt ?? "") || Number.MAX_SAFE_INTEGER) - (Date.parse(right.createdAt ?? "") || Number.MAX_SAFE_INTEGER),
  );
  return { candidates, kept };
}
