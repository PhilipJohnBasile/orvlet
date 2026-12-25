import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import {
  gitBranchStackOperationSchema,
  type GitBranchStackCommit,
  type GitBranchStackLink,
  type GitBranchStackOperation,
  type GitBranchStackRestackPlan,
  type GitBranchStackStoredOperation,
} from "@orvlet/shared";
import type { GitWorktreeService } from "./worktreeService.js";
import { gitLocalSuccess, gitLocalText, type GitLocalRepository } from "./gitLocalRepository.js";
import type { GitBranchStackScope } from "./branchStackStore.js";

export type GitBranchStackRequest = { workspacePath: string; workspaceIdentity?: string };
export type GitBranchStackResolve = (workspacePath: string) => Promise<GitLocalRepository>;
export type GitBranchStackWorktreeMap = Map<string, { path: string; dirty: boolean | null }>;

export function scopeFor(
  request: GitBranchStackRequest,
  repositoryId: string,
): GitBranchStackScope {
  return { workspaceKey: request.workspaceIdentity?.trim() || request.workspacePath, repositoryId };
}

export async function commonRepositoryId(repository: GitLocalRepository): Promise<string> {
  const info = await stat(repository.commonDirectory, { bigint: true });
  if (!info.isDirectory())
    throw new Error("The common Git directory is unavailable. Refresh the repository.");
  return createHash("sha256")
    .update(repository.commonDirectory)
    .update("\0")
    .update(info.dev.toString())
    .update("\0")
    .update(info.ino.toString())
    .update("\0")
    .update(info.birthtimeNs.toString())
    .digest("hex");
}

export async function readBranchHeads(
  repository: GitLocalRepository,
): Promise<Map<string, string>> {
  const result = await repository.run(
    ["for-each-ref", "--no-color", "--format=%(refname:short)%00%(objectname)", "refs/heads"],
    1024 * 1024,
  );
  gitLocalSuccess(result, "listing local branches");
  const heads = new Map<string, string>();
  for (const line of result.stdout.split("\n").filter(Boolean)) {
    const [branch = "", head = ""] = line.split("\0");
    if (!branch || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) continue;
    heads.set(branch, head);
    if (heads.size > 300)
      throw new Error(
        "This repository has more than 300 local branches; reduce the branch count before using stacks.",
      );
  }
  return heads;
}

export async function readBranchHead(
  repository: GitLocalRepository,
  branch: string,
): Promise<string | null> {
  const result = await repository.run([
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}^{commit}`,
  ]);
  if (result.exitCode === 1) return null;
  gitLocalSuccess(result, "reading a branch head");
  const head = result.stdout.trim();
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head) ? head : null;
}

/** The top commit subject of a local branch, used as its pull request title (bounded, sanitized). */
export async function readBranchSubject(
  repository: GitLocalRepository,
  branch: string,
): Promise<string> {
  const result = await repository.run(
    ["log", "-1", "--no-color", "--format=%s", `refs/heads/${branch}`],
    4096,
  );
  gitLocalSuccess(result, "reading a branch subject");
  return gitLocalText(result.stdout.trim()).trim().slice(0, 200) || branch;
}

export async function treeIsClean(repository: GitLocalRepository): Promise<boolean> {
  const result = await repository.run(
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    1024 * 1024,
  );
  gitLocalSuccess(result, "checking an affected worktree");
  return result.stdout.length === 0;
}

export function graphError(
  links: readonly GitBranchStackLink[],
  branches: ReadonlySet<string>,
): string | null {
  const byChild = new Map<string, string>();
  for (const link of links) {
    if (byChild.has(link.branch)) return `More than one parent is saved for ${link.branch}.`;
    byChild.set(link.branch, link.parentBranch);
  }
  for (const branch of byChild.keys()) {
    const visited = new Set<string>();
    let cursor: string | undefined = branch;
    while (cursor) {
      if (visited.has(cursor)) return `The saved branch stack contains a cycle through ${cursor}.`;
      visited.add(cursor);
      cursor = byChild.get(cursor);
    }
  }
  const missingParent = links.find(
    (link) => branches.has(link.branch) && !branches.has(link.parentBranch),
  );
  return missingParent
    ? `The saved parent branch ${missingParent.parentBranch} no longer exists.`
    : null;
}

export function sortLinks(links: readonly GitBranchStackLink[]): GitBranchStackLink[] {
  return [...links].sort((a, b) => a.branch.localeCompare(b.branch));
}

export async function readWorktrees(
  request: GitBranchStackRequest,
  service: GitWorktreeService,
): Promise<GitBranchStackWorktreeMap> {
  const result = await service.list({
    workspacePath: request.workspacePath,
    workspaceIdentity: request.workspaceIdentity,
  });
  const worktrees: GitBranchStackWorktreeMap = new Map();
  for (const item of result.worktrees) {
    if (!item.branch) continue;
    if (worktrees.has(item.branch))
      throw new Error(`Branch ${item.branch} is checked out in more than one worktree.`);
    worktrees.set(item.branch, { path: item.path, dirty: item.isDirty });
  }
  return worktrees;
}

export function publicOperation(
  operation: GitBranchStackStoredOperation,
  cleanupPathForBranch?: (branch: string) => string,
): GitBranchStackOperation {
  return gitBranchStackOperationSchema.parse({
    operationId: operation.operationId,
    status: operation.status,
    rootBranch: operation.plan.rootBranch,
    stepIndex: Math.min(operation.stepIndex, operation.plan.steps.length),
    stepCount: operation.plan.steps.length,
    currentBranch: operation.plan.steps[operation.stepIndex]?.branch ?? null,
    currentWorktreePath: operation.worktreePath,
    conflictedPaths: [],
    backups: operation.backups,
    cleanupWorktrees: operation.cleanupWorktrees.map((entry) => ({
      branch: entry.branch,
      path: entry.path || cleanupPathForBranch?.(entry.branch) || "",
    })),
    message: operation.message,
    updatedAt: operation.updatedAt,
  });
}

export function expectedHead(plan: GitBranchStackRestackPlan, branch: string): string | null {
  return plan.expectedHeads.find((entry) => entry.branch === branch)?.headCommitId ?? null;
}

export async function repositoryAtPath(
  resolve: GitBranchStackResolve,
  path: string,
  commonDirectory: string,
): Promise<GitLocalRepository> {
  const candidate = await resolve(path);
  if (candidate.commonDirectory !== commonDirectory)
    throw new Error("A stack worktree belongs to another Git repository.");
  await candidate.assertIdentity(candidate);
  return candidate;
}

export async function readCommits(
  repository: GitLocalRepository,
  base: string,
  head: string,
): Promise<GitBranchStackCommit[]> {
  const ancestor = await repository.run(["merge-base", "--is-ancestor", base, head]);
  if (ancestor.exitCode === 1)
    throw new Error(
      `Saved stack base ${base.slice(0, 7)} is no longer an ancestor; repair the parent link before restacking.`,
    );
  gitLocalSuccess(ancestor, "checking stack ancestry");
  const merges = await repository.run(["rev-list", "--merges", "--count", `${base}..${head}`]);
  gitLocalSuccess(merges, "checking stack commits");
  if (Number(merges.stdout.trim()) > 0)
    throw new Error(
      "This stack range contains merge commits. Choose a branch range without merges before restacking.",
    );
  const log = await repository.run(
    [
      "log",
      "--reverse",
      "--no-color",
      "--max-count=501",
      "--format=%H%x00%h%x00%s%x1e",
      `${base}..${head}`,
    ],
    1024 * 1024,
  );
  gitLocalSuccess(log, "listing stack commits");
  const records = log.stdout
    .split("\x1e")
    .map((value) => value.replace(/^\n/u, ""))
    .filter(Boolean);
  if (records.length > 500)
    throw new Error("A stack branch contains more than 500 commits to replay.");
  return records.map((line) => {
    const [commitId = "", shortId = "", subject = ""] = line.split("\0");
    return { commitId, shortId, subject: gitLocalText(subject).slice(0, 1024) };
  });
}

export async function repositoryIdForScope(
  resolve: GitBranchStackResolve,
  request: GitBranchStackRequest,
): Promise<{ repository: GitLocalRepository; repositoryId: string; scope: GitBranchStackScope }> {
  const repository = await resolve(request.workspacePath);
  await repository.assertIdentity(repository);
  const repositoryId = await commonRepositoryId(repository);
  return { repository, repositoryId, scope: scopeFor(request, repositoryId) };
}
