import { createHash } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import {
  gitBranchStackStoredOperationSchema,
  type GitBranchStackStoredOperation,
  type GitBranchStackStoreRecord,
  type GitBranchStackStoreTransaction,
} from "@orvlet/shared";
import type { GitWorktreeService } from "./worktreeService.js";
import { gitLocalSuccess, type GitLocalRepository } from "./gitLocalRepository.js";
import type { GitBranchStackStore, GitBranchStackScope } from "./branchStackStore.js";
import {
  expectedHead,
  publicOperation,
  readBranchHead,
  readWorktrees,
  repositoryAtPath,
  type GitBranchStackRequest,
  type GitBranchStackResolve,
} from "./branchStackGit.js";
import { readCurrentBranch } from "./gitOperationState.js";

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

export function createGitBranchStackOperationState(options: {
  resolve: GitBranchStackResolve;
  store: GitBranchStackStore;
  worktrees: GitWorktreeService;
}) {
  const publicResult = (operation: GitBranchStackStoredOperation, scope: GitBranchStackScope) =>
    publicOperation(operation, (branch) =>
      options.store.operationWorktreePath(scope, operation.operationId, branch),
    );

  async function createBackups(
    repository: GitLocalRepository,
    operation: GitBranchStackStoredOperation,
    tx: GitBranchStackStoreTransaction,
  ): Promise<GitBranchStackStoredOperation> {
    const backups = [...operation.backups];
    for (const step of operation.plan.steps) {
      if (backups.some((backup) => backup.branch === step.branch)) continue;
      const branchHash = createHash("sha256").update(step.branch).digest("hex").slice(0, 12);
      const ref = `refs/orvlet/backups/stack-${operation.operationId}/${branchHash}`;
      const current = await repository.run(["rev-parse", "--verify", "--quiet", ref]);
      if (current.exitCode === 0) {
        if (current.stdout.trim() !== step.expectedHeadCommitId)
          throw new Error(`Backup ref ${ref} already exists at another commit.`);
      } else {
        const created = await repository.run(
          [
            "update-ref",
            "--no-deref",
            "--create-reflog",
            "-m",
            `Orvlet stack backup for ${step.branch}`,
            ref,
            step.expectedHeadCommitId,
            "0".repeat(step.expectedHeadCommitId.length),
          ],
          undefined,
          undefined,
          "internal-write",
        );
        gitLocalSuccess(created, "saving a branch stack recovery ref");
      }
      backups.push({ branch: step.branch, ref, commitId: step.expectedHeadCommitId });
      operation = gitBranchStackStoredOperationSchema.parse({
        ...operation,
        backups,
        updatedAt: new Date().toISOString(),
      });
      await tx.write({ ...(await tx.read()), operation });
    }
    return operation;
  }

  async function ensureWorktree(
    repository: GitLocalRepository,
    request: GitBranchStackRequest,
    scope: GitBranchStackScope,
    operation: GitBranchStackStoredOperation,
    stepIndex: number,
    record: GitBranchStackStoreRecord,
    tx: GitBranchStackStoreTransaction,
  ): Promise<{
    repository: GitLocalRepository;
    path: string;
    temporary: boolean;
    operation: GitBranchStackStoredOperation;
  }> {
    const step = operation.plan.steps[stepIndex]!;
    const requiresExistingWorktree = operation.existingWorktreeBranches.includes(step.branch);
    const existingWorktree = requiresExistingWorktree
      ? (await readWorktrees(request, options.worktrees)).get(step.branch)
      : undefined;
    const isolatedRebase = step.commits.length > 0;
    const temporary = isolatedRebase || !requiresExistingWorktree;
    const operationPath = options.store.operationWorktreePath(
      scope,
      operation.operationId,
      step.branch,
    );
    const path =
      operation.worktreePath ??
      (isolatedRebase
        ? operationPath
        : (step.worktreePath ?? existingWorktree?.path ?? (temporary ? operationPath : null)));
    if (!path)
      throw new Error(`The worktree for ${step.branch} is unavailable. Refresh before continuing.`);
    operation = gitBranchStackStoredOperationSchema.parse({
      ...operation,
      worktreePath: path,
      temporaryWorktree: temporary,
      updatedAt: new Date().toISOString(),
    });
    await tx.write({ ...record, operation });
    const target = await repositoryAtPath(options.resolve, path, repository.commonDirectory).catch(
      () => null,
    );
    if (target) {
      const currentBranch = await readCurrentBranch(target.run);
      if (isolatedRebase ? currentBranch !== null : currentBranch !== step.branch)
        throw new Error(`The operation worktree no longer has ${step.branch} checked out.`);
      return { repository: target, path, temporary, operation };
    }
    if (!temporary)
      throw new Error(`The worktree for ${step.branch} is unavailable. Refresh before continuing.`);
    await mkdir(dirname(path), { recursive: true });
    try {
      await stat(path);
      throw new Error("The temporary stack worktree path is occupied; Orvlet left it unchanged.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Save ownership before Git creates the clean operation worktree so a Host restart can resume it.
    const added = await repository.run(
      isolatedRebase
        ? [
            ...NO_HOOKS,
            "worktree",
            "add",
            "--detach",
            "--quiet",
            "--",
            path,
            step.expectedHeadCommitId,
          ]
        : [...NO_HOOKS, "worktree", "add", "--quiet", "--", path, step.branch],
      1024 * 1024,
    );
    gitLocalSuccess(added, "creating a clean operation worktree");
    return {
      repository: await repositoryAtPath(options.resolve, path, repository.commonDirectory),
      path,
      temporary,
      operation,
    };
  }

  async function cleanupTemporary(repository: GitLocalRepository, path: string): Promise<boolean> {
    const target = await repositoryAtPath(options.resolve, path, repository.commonDirectory).catch(
      () => null,
    );
    if (!target) return false;
    const status = await target.run(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"],
      1024 * 1024,
    );
    gitLocalSuccess(status, "checking an operation worktree before cleanup");
    if (status.stdout.length > 0) return false;
    const removed = await repository.run(["worktree", "remove", "--", path], 1024 * 1024);
    return removed.exitCode === 0;
  }

  async function stepStillPinned(
    repository: GitLocalRepository,
    operation: GitBranchStackStoredOperation,
    stepIndex: number,
  ): Promise<string> {
    const step = operation.plan.steps[stepIndex]!;
    const branchHead = await readBranchHead(repository, step.branch);
    if (branchHead !== step.expectedHeadCommitId)
      throw new Error(
        `Branch ${step.branch} moved since the preview. Its recovery ref was kept; refresh before continuing.`,
      );
    const completedParent = operation.completedHeads.find(
      (entry) => entry.branch === step.parentBranch,
    )?.headCommitId;
    const parentHead = await readBranchHead(repository, step.parentBranch);
    const expectedParent = completedParent ?? expectedHead(operation.plan, step.parentBranch);
    if (parentHead !== expectedParent)
      throw new Error(
        `Parent branch ${step.parentBranch} moved during the restack. Later branches were left untouched.`,
      );
    return parentHead!;
  }

  async function persistOperation(
    tx: GitBranchStackStoreTransaction,
    record: GitBranchStackStoreRecord,
    operation: GitBranchStackStoredOperation,
  ): Promise<GitBranchStackStoreRecord> {
    const parsed = gitBranchStackStoredOperationSchema.parse({
      ...operation,
      updatedAt: new Date().toISOString(),
    });
    const next = { ...record, operation: parsed };
    await tx.write(next);
    return next;
  }

  async function finishStep(
    repository: GitLocalRepository,
    record: GitBranchStackStoreRecord,
    operation: GitBranchStackStoredOperation,
    tx: GitBranchStackStoreTransaction,
    path: string,
    temporary: boolean,
    expectedParentHeadCommitId: string,
    expectedCompletedHeadCommitId: string,
  ): Promise<GitBranchStackStoredOperation> {
    const step = operation.plan.steps[operation.stepIndex]!;
    const parentHead = await readBranchHead(repository, step.parentBranch);
    const head = await readBranchHead(repository, step.branch);
    if (parentHead !== expectedParentHeadCommitId || head !== expectedCompletedHeadCommitId) {
      return (await persistOperation(
        tx,
        record,
        gitBranchStackStoredOperationSchema.parse({
          ...operation,
          status: "recovery-required",
          worktreePath: path,
          temporaryWorktree: temporary,
          message: `The ${step.branch} or ${step.parentBranch} ref changed before completion could be recorded. The applied heads were not adopted as new graph state; recovery refs and the operation worktree were kept, and later branches were left untouched.`,
        }),
      )).operation!;
    }
    const links = record.links.map((link) =>
      link.branch === step.branch ? { ...link, baseCommitId: expectedParentHeadCommitId } : link,
    );
    let next = gitBranchStackStoredOperationSchema.parse({
      ...operation,
      status: "running",
      stepIndex: operation.stepIndex + 1,
      worktreePath: null,
      temporaryWorktree: false,
      completedHeads: [
        ...operation.completedHeads.filter((entry) => entry.branch !== step.branch),
        { branch: step.branch, headCommitId: expectedCompletedHeadCommitId },
      ],
      cleanupWorktrees: temporary
        ? [...operation.cleanupWorktrees, { branch: step.branch, path }]
        : operation.cleanupWorktrees,
      message: `Restacked ${step.branch} onto ${step.parentBranch}.`,
    });
    const saved = await persistOperation(tx, { ...record, links }, next);
    if (temporary) {
      const removed = await cleanupTemporary(repository, path).catch(() => false);
      if (removed) {
        next = gitBranchStackStoredOperationSchema.parse({
          ...saved.operation!,
          cleanupWorktrees: saved.operation!.cleanupWorktrees.filter((item) => item.path !== path),
        });
        return (await persistOperation(tx, saved, next)).operation!;
      }
    }
    return saved.operation!;
  }

  return {
    cleanupTemporary,
    createBackups,
    ensureWorktree,
    finishStep,
    persistOperation,
    publicResult,
    stepStillPinned,
  };
}
