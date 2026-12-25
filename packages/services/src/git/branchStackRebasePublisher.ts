import {
  gitBranchStackStoredOperationSchema,
  type GitBranchStackRestackStep,
  type GitBranchStackStoredOperation,
  type GitBranchStackStoreRecord,
  type GitBranchStackStoreTransaction,
} from "@orvlet/shared";
import type { GitWorktreeService } from "./worktreeService.js";
import type { GitLocalRepository } from "./gitLocalRepository.js";
import {
  readBranchHead,
  readWorktrees,
  repositoryAtPath,
  treeIsClean,
  type GitBranchStackRequest,
  type GitBranchStackResolve,
} from "./branchStackGit.js";
import { readCurrentBranch, readHeadCommit, readOperationInProgress } from "./gitOperationState.js";

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const EDITOR_ENV = { GIT_EDITOR: ":", GIT_TERMINAL_PROMPT: "0" };

type PersistOperation = (
  tx: GitBranchStackStoreTransaction,
  record: GitBranchStackStoreRecord,
  operation: GitBranchStackStoredOperation,
) => Promise<GitBranchStackStoreRecord>;

export function usesIsolatedBranchStackRebase(step: GitBranchStackRestackStep): boolean {
  return step.commits.length > 0;
}

export function createGitBranchStackRebasePublisher(
  options: {
    resolve: GitBranchStackResolve;
    worktrees: GitWorktreeService;
  },
  persistOperation: PersistOperation,
) {
  return async function publish(
    request: GitBranchStackRequest,
    repository: GitLocalRepository,
    operation: GitBranchStackStoredOperation,
    record: GitBranchStackStoreRecord,
    tx: GitBranchStackStoreTransaction,
    step: GitBranchStackRestackStep,
    operationWorktreePath: string,
    expectedParentHeadCommitId: string,
    rebasedHeadCommitId: string,
  ): Promise<GitBranchStackStoredOperation | null> {
    const requireRecovery = async (message: string) => {
      const saved = await persistOperation(
        tx,
        record,
        gitBranchStackStoredOperationSchema.parse({
          ...operation,
          status: "recovery-required",
          worktreePath: operationWorktreePath,
          temporaryWorktree: true,
          message,
        }),
      );
      return saved.operation!;
    };

    if ((await readBranchHead(repository, step.parentBranch)) !== expectedParentHeadCommitId) {
      return await requireRecovery(
        `Parent ${step.parentBranch} moved before ${step.branch} could be published. The existing branch worktree was left in place; recovery refs and the operation worktree were kept.`,
      );
    }
    if ((await readBranchHead(repository, step.branch)) !== step.expectedHeadCommitId) {
      return await requireRecovery(
        `Branch ${step.branch} moved before the rewritten head could be published. The operation worktree and recovery refs were kept.`,
      );
    }

    const branchWorktree = (await readWorktrees(request, options.worktrees)).get(step.branch);
    const isOriginalWorktree = Boolean(
      branchWorktree && branchWorktree.path !== operationWorktreePath,
    );
    const publishPath = isOriginalWorktree ? branchWorktree!.path : operationWorktreePath;
    const publishRepository = isOriginalWorktree
      ? await repositoryAtPath(options.resolve, publishPath, repository.commonDirectory).catch(
          () => null,
        )
      : await repositoryAtPath(
          options.resolve,
          operationWorktreePath,
          repository.commonDirectory,
        ).catch(() => null);
    if (!publishRepository) {
      return await requireRecovery(
        `The worktree for ${step.branch} is unavailable. Its rewritten head was kept in the operation worktree with the recovery refs.`,
      );
    }

    const currentBranch = await readCurrentBranch(publishRepository.run);
    const currentHead = await readHeadCommit(publishRepository.run);
    const expectedBranch = isOriginalWorktree ? step.branch : null;
    const expectedHead = isOriginalWorktree ? step.expectedHeadCommitId : rebasedHeadCommitId;
    if (currentBranch !== expectedBranch || currentHead !== expectedHead) {
      return await requireRecovery(
        `The ${step.branch} worktree changed before the rewritten head could be published. Recovery refs and the operation worktree were kept.`,
      );
    }
    if (await readOperationInProgress(publishRepository.gitDirectory)) {
      return await requireRecovery(
        `A Git operation is active in the ${step.branch} worktree. Recovery refs and the operation worktree were kept.`,
      );
    }
    if (isOriginalWorktree && !(await treeIsClean(publishRepository))) {
      return await requireRecovery(
        `The existing ${step.branch} worktree has local changes. It and the operation worktree were left in place; recovery refs were kept.`,
      );
    }

    const checkout = await publishRepository.run(
      [...NO_HOOKS, "checkout", "--no-overwrite-ignore", "-B", step.branch, rebasedHeadCommitId],
      1024 * 1024,
      EDITOR_ENV,
    );
    if (checkout.exitCode !== 0) {
      return await requireRecovery(
        `Git refused to publish the rewritten ${step.branch} head into the worktree. Inspect it before continuing; recovery refs and the operation worktree were kept.`,
      );
    }

    if ((await readBranchHead(repository, step.branch)) !== rebasedHeadCommitId) {
      return await requireRecovery(
        `The ${step.branch} ref did not reach the rewritten head. Recovery refs and the operation worktree were kept.`,
      );
    }
    if ((await readBranchHead(repository, step.parentBranch)) !== expectedParentHeadCommitId) {
      return await requireRecovery(
        `Parent ${step.parentBranch} moved while ${step.branch} was being published. Recovery refs were kept and later branches were left untouched.`,
      );
    }
    return null;
  };
}
