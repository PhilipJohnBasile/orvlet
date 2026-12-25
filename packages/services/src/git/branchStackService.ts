import {
  gitBranchStackControlRequestSchema,
  gitBranchStackOperationSchema,
  gitBranchStackStoredOperationSchema,
  type GitBranchStackStoredOperation,
  type GitBranchStackStoreRecord,
  type GitBranchStackStoreTransaction,
} from "@orvlet/shared";
import type { GitWorktreeService } from "./worktreeService.js";
import { gitLocalSuccess, type GitLocalRepository } from "./gitLocalRepository.js";
import type { GitBranchStackStore, GitBranchStackScope } from "./branchStackStore.js";
import { createGitBranchStackPlanner } from "./branchStackPlanner.js";
import { createGitBranchStackOperationState } from "./branchStackOperationState.js";
import {
  createGitBranchStackRebasePublisher,
  usesIsolatedBranchStackRebase,
} from "./branchStackRebasePublisher.js";
import { createGitBranchStackRestackStarter } from "./branchStackRestackStart.js";
import {
  readBranchHead,
  readWorktrees,
  repositoryAtPath,
  treeIsClean,
  type GitBranchStackRequest,
  type GitBranchStackResolve,
} from "./branchStackGit.js";
import {
  readConflictedPaths,
  readCurrentBranch,
  readHeadCommit,
  readOperationInProgress,
} from "./gitOperationState.js";

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"],
  EDITOR_ENV = { GIT_EDITOR: ":", GIT_TERMINAL_PROMPT: "0" };

export function createGitBranchStackService(options: {
  resolve: GitBranchStackResolve;
  store: GitBranchStackStore;
  worktrees: GitWorktreeService;
}) {
  const planner = createGitBranchStackPlanner(options);

  const {
    createBackups,
    ensureWorktree,
    cleanupTemporary,
    stepStillPinned,
    persistOperation,
    finishStep,
    publicResult,
  } = createGitBranchStackOperationState(options);
  const publishRebasedBranch = createGitBranchStackRebasePublisher(
    { resolve: options.resolve, worktrees: options.worktrees },
    persistOperation,
  );

  async function runSteps(
    repository: GitLocalRepository,
    request: GitBranchStackRequest,
    scope: GitBranchStackScope,
    initialRecord: GitBranchStackStoreRecord,
    initialOperation: GitBranchStackStoredOperation,
    tx: GitBranchStackStoreTransaction,
  ) {
    let record = initialRecord;
    let operation = initialOperation;
    while (operation.stepIndex < operation.plan.steps.length) {
      const step = operation.plan.steps[operation.stepIndex]!;
      const parentHead = await stepStillPinned(repository, operation, operation.stepIndex);
      record = await tx.read();
      const worktree = await ensureWorktree(
        repository,
        request,
        scope,
        operation,
        operation.stepIndex,
        record,
        tx,
      );
      operation = worktree.operation;
      const target = worktree.repository;
      await target.assertIdentity(target);
      const isolatedRebase = usesIsolatedBranchStackRebase(step);
      const currentBranch = await readCurrentBranch(target.run);
      const currentHead = await readHeadCommit(target.run);
      if (
        (isolatedRebase ? currentBranch !== null : currentBranch !== step.branch) ||
        currentHead !== step.expectedHeadCommitId
      ) {
        throw new Error(
          `Worktree ${step.branch} moved since the preview (now ${currentBranch ?? "detached"} at ${currentHead.slice(0, 12)}). Recovery refs were kept.`,
        );
      }
      if (await readOperationInProgress(target.gitDirectory))
        throw new Error(`A Git operation is already in progress in ${step.branch}'s worktree.`);
      if (!(await treeIsClean(target)))
        throw new Error(`Commit or stash changes in ${step.branch}'s worktree before restacking.`);
      // `checkout -B <name>` cannot take "--", so a name that starts with a dash is refused rather than read as an option.
      if (!step.commits.length && step.branch.startsWith("-")) {
        throw new Error(`Cannot restack ${step.branch}: branch names that start with a dash are not supported here.`);
      }
      const result = step.commits.length
        ? await target.run(
            [...NO_HOOKS, "rebase", "--no-verify", "--onto", parentHead, step.baseCommitId],
            1024 * 1024,
            EDITOR_ENV,
          )
        : await target.run(
            [...NO_HOOKS, "checkout", "--no-overwrite-ignore", "-B", step.branch, parentHead],
            1024 * 1024,
            EDITOR_ENV,
          );
      const operationInProgress = await readOperationInProgress(target.gitDirectory);
      if (result.exitCode !== 0 || operationInProgress) {
        const conflicts =
          operationInProgress === "rebase" ? await readConflictedPaths(target.run) : [];
        record = await persistOperation(
          tx,
          record,
          gitBranchStackStoredOperationSchema.parse({
            ...operation,
            status: operationInProgress === "rebase" ? "conflicts" : "recovery-required",
            worktreePath: worktree.path,
            temporaryWorktree: worktree.temporary,
            message:
              operationInProgress === "rebase"
                ? `Resolve conflicts in ${step.branch}'s worktree, then Continue or Abort.`
                : `Git did not complete the restack of ${step.branch}. The recovery refs were kept; inspect the worktree before continuing.`,
          }),
        );
        operation = record.operation!;
        return gitBranchStackOperationSchema.parse({
          ...publicResult(operation, scope),
          currentBranch: step.branch,
          currentWorktreePath: worktree.path,
          conflictedPaths: conflicts,
        });
      }
      if ((await readBranchHead(repository, step.parentBranch)) !== parentHead) {
        record = await persistOperation(
          tx,
          record,
          gitBranchStackStoredOperationSchema.parse({
            ...operation,
            status: "recovery-required",
            worktreePath: worktree.path,
            temporaryWorktree: worktree.temporary,
            message: `Parent ${step.parentBranch} moved while ${step.branch} was being restacked. This branch used the pinned parent head; recovery refs were kept and later branches were left untouched.`,
          }),
        );
        return gitBranchStackOperationSchema.parse({
          ...publicResult(record.operation!, scope),
          currentBranch: step.branch,
          currentWorktreePath: worktree.path,
        });
      }
      record = await tx.read();
      const completedHead = isolatedRebase ? await readHeadCommit(target.run) : parentHead;
      if (isolatedRebase) {
        const recovery = await publishRebasedBranch(
          request,
          repository,
          operation,
          record,
          tx,
          step,
          worktree.path,
          parentHead,
          completedHead,
        );
        if (recovery) {
          operation = recovery;
          return gitBranchStackOperationSchema.parse({
            ...publicResult(operation, scope),
            currentBranch: step.branch,
            currentWorktreePath: worktree.path,
          });
        }
      }
      operation = await finishStep(
        repository,
        record,
        operation,
        tx,
        worktree.path,
        worktree.temporary,
        parentHead,
        completedHead,
      );
      if (operation.status === "recovery-required") return publicResult(operation, scope);
      record = await tx.read();
    }
    record = await persistOperation(
      tx,
      record,
      gitBranchStackStoredOperationSchema.parse({
        ...operation,
        status: "completed",
        worktreePath: null,
        temporaryWorktree: false,
        message: `Restacked ${operation.plan.steps.length} dependent branch${operation.plan.steps.length === 1 ? "" : "es"}. Recovery refs remain under refs/orvlet/backups/.`,
      }),
    );
    return publicResult(record.operation!, scope);
  }

  const startBranchStackRestack = createGitBranchStackRestackStarter({
    store: options.store,
    planner,
    createBackups,
    persistOperation,
    runSteps,
  });

  async function controlBranchStackRestack(input: unknown) {
    const request = gitBranchStackControlRequestSchema.parse(input);
    const { repository, scope } = await planner.context(request);
    return await options.store.withLock(scope, async (tx) => {
      let record = await tx.read();
      let operation = record.operation;
      if (!operation || operation.operationId !== request.operationId)
        throw new Error("The branch restack is no longer available. Refresh the stack view.");
      if (["completed", "aborted"].includes(operation.status))
        return publicResult(operation, scope);
      const step = operation.plan.steps[operation.stepIndex];
      if (!step) throw new Error("The branch restack has no remaining steps.");
      const requiresExistingWorktree = operation.existingWorktreeBranches.includes(step.branch);
      const existingWorktree = requiresExistingWorktree
        ? (await readWorktrees(request, options.worktrees)).get(step.branch)
        : undefined;
      const isolatedRebase = usesIsolatedBranchStackRebase(step);
      const path =
        operation.worktreePath ??
        (isolatedRebase
          ? options.store.operationWorktreePath(scope, operation.operationId, step.branch)
          : (step.worktreePath ??
            existingWorktree?.path ??
            (requiresExistingWorktree
              ? null
              : options.store.operationWorktreePath(scope, operation.operationId, step.branch))));
      const target = path
        ? await repositoryAtPath(options.resolve, path, repository.commonDirectory).catch(
            () => null,
          )
        : null;
      const nativeOperation = target ? await readOperationInProgress(target.gitDirectory) : null;
      if (request.action === "abort") {
        let cleanupWorktrees = operation.cleanupWorktrees;
        if (nativeOperation === "rebase" && target) {
          const stopped = await target.run(
            [...NO_HOOKS, "rebase", "--quit"],
            1024 * 1024,
            EDITOR_ENV,
          );
          gitLocalSuccess(stopped, "stopping the current stack rebase");
          if ((await readBranchHead(repository, step.branch)) !== step.expectedHeadCommitId)
            throw new Error(
              "The branch moved while stopping the rebase. Recovery refs and the operation worktree were kept.",
            );
        } else if ((await readBranchHead(repository, step.branch)) !== step.expectedHeadCommitId) {
          throw new Error(
            "The current branch moved outside the recorded rebase. Recovery refs were kept; use the Git Undo view to inspect them.",
          );
        }
        if (
          operation.temporaryWorktree &&
          path &&
          !(await cleanupTemporary(repository, path).catch(() => false)) &&
          !cleanupWorktrees.some((entry) => entry.path === path)
        ) {
          cleanupWorktrees = [...cleanupWorktrees, { branch: step.branch, path }];
        }
        record = await persistOperation(
          tx,
          record,
          gitBranchStackStoredOperationSchema.parse({
            ...operation,
            status: "aborted",
            worktreePath: null,
            temporaryWorktree: false,
            cleanupWorktrees,
            message:
              "The current rebase was stopped. Any earlier completed branches remain restacked; recovery refs were kept. Operation worktrees with local data were left for inspection.",
          }),
        );
        return publicResult(record.operation!, scope);
      }
      if (operation.status === "recovery-required")
        throw new Error(
          "This restack needs manual recovery. Its backup refs and journal were kept.",
        );
      if (
        isolatedRebase &&
        (!target ||
          (operation.status === "conflicts" && nativeOperation !== "rebase") ||
          (nativeOperation !== "rebase" &&
            (await readHeadCommit(target.run)) !== step.expectedHeadCommitId))
      ) {
        record = await persistOperation(
          tx,
          record,
          gitBranchStackStoredOperationSchema.parse({
            ...operation,
            status: "recovery-required",
            worktreePath: path,
            temporaryWorktree: true,
            message: `The isolated rebase for ${step.branch} no longer matches its journal. The original branch worktree was left in place; recovery refs and the operation worktree were kept.`,
          }),
        );
        return gitBranchStackOperationSchema.parse({
          ...publicResult(record.operation!, scope),
          currentBranch: step.branch,
          currentWorktreePath: path,
        });
      }
      operation = await createBackups(repository, operation, tx);
      record = await tx.read();
      if (nativeOperation === "rebase" && target) {
        const parentHead = await stepStillPinned(repository, operation, operation.stepIndex);
        const conflicts = await readConflictedPaths(target.run);
        if (conflicts.length)
          throw new Error("Resolve and stage every conflicted file before continuing.");
        const continued = await target.run(
          [...NO_HOOKS, "rebase", "--continue"],
          1024 * 1024,
          EDITOR_ENV,
        );
        if (continued.exitCode !== 0 || (await readOperationInProgress(target.gitDirectory))) {
          const nextConflicts = await readConflictedPaths(target.run);
          record = await persistOperation(
            tx,
            record,
            gitBranchStackStoredOperationSchema.parse({
              ...operation,
              status: "conflicts",
              message: "Git stopped again. Resolve conflicts, then Continue or Abort.",
            }),
          );
          operation = record.operation!;
          return gitBranchStackOperationSchema.parse({
            ...publicResult(operation, scope),
            conflictedPaths: nextConflicts,
          });
        }
        record = await tx.read();
        const completedHead = isolatedRebase ? await readHeadCommit(target.run) : parentHead;
        if (isolatedRebase) {
          const recovery = await publishRebasedBranch(
            request,
            repository,
            operation,
            record,
            tx,
            step,
            path!,
            parentHead,
            completedHead,
          );
          if (recovery) {
            operation = recovery;
            return gitBranchStackOperationSchema.parse({
              ...publicResult(operation, scope),
              currentBranch: step.branch,
              currentWorktreePath: path,
            });
          }
        }
        record = await tx.read();
        operation = await finishStep(
          repository,
          record,
          operation,
          tx,
          path!,
          operation.temporaryWorktree,
          parentHead,
          completedHead,
        );
        if (operation.status === "recovery-required") return publicResult(operation, scope);
        record = await tx.read();
      } else if ((await readBranchHead(repository, step.branch)) !== step.expectedHeadCommitId) {
        record = await persistOperation(
          tx,
          record,
          gitBranchStackStoredOperationSchema.parse({
            ...operation,
            status: "recovery-required",
            message: "The branch changed while Orvlet was stopped. Recovery refs were kept.",
          }),
        );
        operation = record.operation!;
        throw new Error(
          "The branch changed while Orvlet was stopped. Inspect its backup ref before continuing.",
        );
      }
      return await runSteps(repository, request, scope, record, operation, tx);
    });
  }

  return {
    getBranchStackState: planner.getBranchStackState,
    setBranchStackParent: planner.setBranchStackParent,
    previewBranchStackRestack: planner.previewBranchStackRestack,
    startBranchStackRestack,
    controlBranchStackRestack,
  };
}
