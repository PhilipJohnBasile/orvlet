import {
  gitBranchStackRestackPlanSchema,
  gitBranchStackRestackRequestSchema,
  gitBranchStackSetParentRequestSchema,
  gitBranchStackStateRequestSchema,
  gitBranchStackStateSchema,
  type GitBranchStackEntry,
  type GitBranchStackLink,
  type GitBranchStackRestackPlan,
  type GitBranchStackState,
  type GitBranchStackStoreRecord,
  type GitBranchStackStoreTransaction,
} from "@orvlet/shared";
import type { GitBranchStackScope, GitBranchStackStore } from "./branchStackStore.js";
import type { GitWorktreeService } from "./worktreeService.js";
import { gitLocalSuccess, type GitLocalRepository } from "./gitLocalRepository.js";
import {
  readConflictedPaths,
  readCurrentBranch,
  readOperationInProgress,
} from "./gitOperationState.js";
import {
  graphError,
  commonRepositoryId,
  publicOperation,
  readBranchHead,
  readBranchHeads,
  readCommits,
  readWorktrees,
  repositoryAtPath,
  repositoryIdForScope,
  sortLinks,
  treeIsClean,
  type GitBranchStackRequest,
  type GitBranchStackResolve,
} from "./branchStackGit.js";

export function createGitBranchStackPlanner(options: {
  resolve: GitBranchStackResolve;
  store: GitBranchStackStore;
  worktrees: GitWorktreeService;
}) {
  async function context(request: GitBranchStackRequest) {
    return await repositoryIdForScope(options.resolve, request);
  }

  async function plan(
    repository: GitLocalRepository,
    request: GitBranchStackRequest,
    record: GitBranchStackStoreRecord,
    rootBranch: string,
  ): Promise<GitBranchStackRestackPlan> {
    const heads = await readBranchHeads(repository);
    const links = sortLinks(record.links);
    const issue = graphError(links, new Set(heads.keys()));
    if (issue) throw new Error(issue);
    if (!heads.has(rootBranch)) throw new Error(`Local branch ${rootBranch} no longer exists.`);
    const byParent = new Map<string, string[]>();
    for (const link of links)
      byParent.set(link.parentBranch, [...(byParent.get(link.parentBranch) ?? []), link.branch]);
    for (const children of byParent.values()) children.sort((a, b) => a.localeCompare(b));
    const descendants: string[] = [];
    const visit = (branch: string) => {
      for (const child of byParent.get(branch) ?? []) {
        descendants.push(child);
        visit(child);
      }
    };
    visit(rootBranch);
    if (!descendants.length)
      throw new Error(`No dependent branches are linked beneath ${rootBranch}.`);
    const worktrees = await readWorktrees(request, options.worktrees);
    const steps = [];
    const affected = new Set([rootBranch, ...descendants]);
    for (const branch of descendants) {
      const link = links.find((entry) => entry.branch === branch)!;
      const parentHead = heads.get(link.parentBranch)!;
      const childHead = heads.get(branch)!;
      const worktree = worktrees.get(branch);
      if (worktree) {
        const tree = await repositoryAtPath(
          options.resolve,
          worktree.path,
          repository.commonDirectory,
        );
        if ((await readCurrentBranch(tree.run)) !== branch)
          throw new Error(`The worktree for ${branch} changed branches. Refresh and try again.`);
        if (await readOperationInProgress(tree.gitDirectory))
          throw new Error(`Finish the Git operation in ${branch}'s worktree before restacking.`);
        if (!(await treeIsClean(tree)))
          throw new Error(`Commit or stash changes in ${branch}'s worktree before restacking.`);
      }
      const commits = await readCommits(repository, link.baseCommitId, childHead);
      steps.push({
        branch,
        parentBranch: link.parentBranch,
        baseCommitId: link.baseCommitId,
        expectedHeadCommitId: childHead,
        expectedParentHeadCommitId: parentHead,
        worktreePath: worktree?.path ?? null,
        commits,
      });
    }
    const expectedHeads = [...affected]
      .sort((a, b) => a.localeCompare(b))
      .map((branch) => ({ branch, headCommitId: heads.get(branch)! }));
    const repositoryId = await commonRepositoryId(repository);
    return gitBranchStackRestackPlanSchema.parse({
      repositoryId,
      rootBranch,
      expectedHeads,
      links: links.filter((link) => affected.has(link.branch)),
      steps,
    });
  }

  async function buildState(
    request: GitBranchStackRequest,
    repository: GitLocalRepository,
    scope: GitBranchStackScope,
    tx: GitBranchStackStoreTransaction,
  ): Promise<GitBranchStackState> {
    const record = await tx.read();
    const heads = await readBranchHeads(repository);
    const linksByBranch = new Map(record.links.map((link) => [link.branch, link]));
    const listedWorktrees = await options.worktrees.list({
      workspacePath: request.workspacePath,
      workspaceIdentity: request.workspaceIdentity,
    });
    const treeByBranch = new Map(
      listedWorktrees.worktrees.filter((tree) => tree.branch).map((tree) => [tree.branch!, tree]),
    );
    const branches = [...heads]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([branch, headCommitId]): GitBranchStackEntry => {
        const link = linksByBranch.get(branch);
        const tree = treeByBranch.get(branch);
        return {
          branch,
          headCommitId,
          parentBranch: link?.parentBranch ?? null,
          baseCommitId: link?.baseCommitId ?? null,
          missingParent: Boolean(link && !heads.has(link.parentBranch)),
          worktreePath: tree?.path ?? null,
          dirty: tree?.isDirty ?? null,
        };
      });
    let operation = record.operation
      ? publicOperation(record.operation, (branch) =>
          options.store.operationWorktreePath(scope, record.operation!.operationId, branch),
        )
      : null;
    if (
      record.operation &&
      ["running", "conflicts", "interrupted"].includes(record.operation.status)
    ) {
        const step = record.operation.plan.steps[record.operation.stepIndex];
      if (step) {
        const hasExistingWorktree = record.operation.existingWorktreeBranches.includes(step.branch);
        const isolatedRebase = step.commits.length > 0;
        const path = hasExistingWorktree
          ? (record.operation.worktreePath ??
            (isolatedRebase
              ? options.store.operationWorktreePath(scope, record.operation.operationId, step.branch)
              : (step.worktreePath ?? treeByBranch.get(step.branch)?.path ?? null)))
          : options.store.operationWorktreePath(scope, record.operation.operationId, step.branch);
        const target = path
          ? await repositoryAtPath(options.resolve, path, repository.commonDirectory).catch(
              () => null,
            )
          : null;
        if (target && (await readOperationInProgress(target.gitDirectory)) === "rebase") {
          const conflicts = await readConflictedPaths(target.run);
          operation = {
            ...operation!,
            status: conflicts.length ? "conflicts" : "running",
            currentWorktreePath: path,
            currentBranch: step.branch,
            conflictedPaths: conflicts,
          };
        } else {
          const current = await readBranchHead(repository, step.branch);
          operation = {
            ...operation!,
            status: current === step.expectedHeadCommitId ? "interrupted" : "recovery-required",
            currentWorktreePath: path,
            currentBranch: step.branch,
            message:
              current === step.expectedHeadCommitId
                ? "Orvlet restarted before this branch finished. Continue to resume, or Abort to stop the remaining restack."
                : "Git moved this branch outside the recorded rebase. Review its backup ref before continuing.",
          };
        }
      }
    }
    const staleLinks = record.links.filter((link) => !heads.has(link.branch));
    return gitBranchStackStateSchema.parse({
      branches,
      staleLinks,
      graphError: graphError(record.links, new Set(heads.keys())),
      operation,
    });
  }

  async function getBranchStackState(input: unknown): Promise<GitBranchStackState> {
    const request = gitBranchStackStateRequestSchema.parse(input);
    const { repository, scope } = await context(request);
    return await options.store.withLock(
      scope,
      async (tx) => await buildState(request, repository, scope, tx),
    );
  }

  async function setBranchStackParent(input: unknown): Promise<GitBranchStackState> {
    const request = gitBranchStackSetParentRequestSchema.parse(input);
    const { repository, scope } = await context(request);
    return await options.store.withLock(scope, async (tx) => {
      const record = await tx.read();
      if (record.operation && !["completed", "aborted"].includes(record.operation.status))
        throw new Error("Finish or abort the active branch restack before changing its graph.");
      const heads = await readBranchHeads(repository);
      const childHead = heads.get(request.branch) ?? null;
      if (childHead !== request.expectedHeadCommitId)
        throw new Error(
          "The branch moved since the stack graph was loaded. Refresh and try again.",
        );
      if (!childHead && (request.parentBranch || request.expectedHeadCommitId !== null))
        throw new Error(`Local branch ${request.branch} no longer exists.`);
      let link: GitBranchStackLink | null = null;
      if (request.parentBranch) {
        const parentHead = heads.get(request.parentBranch);
        if (!childHead || !parentHead) throw new Error("Choose two existing local branches.");
        if (request.expectedParentHeadCommitId !== parentHead)
          throw new Error("The parent branch moved. Refresh and try again.");
        if (request.branch === request.parentBranch)
          throw new Error("A branch cannot be its own parent.");
        const check = await repository.run(["check-ref-format", `refs/heads/${request.branch}`]);
        gitLocalSuccess(check, "validating the child branch");
        const parentCheck = await repository.run([
          "check-ref-format",
          `refs/heads/${request.parentBranch}`,
        ]);
        gitLocalSuccess(parentCheck, "validating the parent branch");
        const base = await repository.run(["merge-base", parentHead, childHead]);
        gitLocalSuccess(base, "finding the stack base");
        const baseCommitId = base.stdout.trim();
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(baseCommitId))
          throw new Error("Git could not identify a shared stack base.");
        link = { branch: request.branch, parentBranch: request.parentBranch, baseCommitId };
      } else if (request.expectedParentHeadCommitId !== null) {
        throw new Error("The parent branch changed. Refresh and try again.");
      }
      const links = record.links.filter((entry) => entry.branch !== request.branch);
      if (link) links.push(link);
      const issue = graphError(links, new Set(heads.keys()));
      if (issue) throw new Error(issue);
      const nextLinks = sortLinks(links);
      await tx.write({ ...record, links: nextLinks });
      return await buildState(request, repository, scope, {
        ...tx,
        read: async () => ({ ...record, links: nextLinks }),
      });
    });
  }

  async function previewBranchStackRestack(input: unknown): Promise<GitBranchStackRestackPlan> {
    const request = gitBranchStackRestackRequestSchema.parse(input);
    const { repository, scope } = await context(request);
    return await options.store.withLock(scope, async (tx) => {
      const record = await tx.read();
      if (record.operation && !["completed", "aborted"].includes(record.operation.status))
        throw new Error("Finish or abort the active branch restack before planning another.");
      return await plan(repository, request, record, request.rootBranch);
    });
  }

  return { context, plan, getBranchStackState, setBranchStackParent, previewBranchStackRestack };
}
