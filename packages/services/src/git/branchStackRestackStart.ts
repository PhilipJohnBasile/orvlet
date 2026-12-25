import { randomUUID } from "node:crypto";
import {
  gitBranchStackStartRestackRequestSchema,
  gitBranchStackStoredOperationSchema,
  type GitBranchStackOperation,
  type GitBranchStackStoredOperation,
  type GitBranchStackStoreRecord,
  type GitBranchStackStoreTransaction,
} from "@orvlet/shared";
import type { GitBranchStackScope, GitBranchStackStore } from "./branchStackStore.js";
import { createGitBranchStackPlanner } from "./branchStackPlanner.js";
import { createGitBranchStackOperationState } from "./branchStackOperationState.js";
import type { GitLocalRepository } from "./gitLocalRepository.js";
import type { GitBranchStackRequest } from "./branchStackGit.js";

type Planner = ReturnType<typeof createGitBranchStackPlanner>;
type OperationState = ReturnType<typeof createGitBranchStackOperationState>;
type RunSteps = (
  repository: GitLocalRepository,
  request: GitBranchStackRequest,
  scope: GitBranchStackScope,
  record: GitBranchStackStoreRecord,
  operation: GitBranchStackStoredOperation,
  tx: GitBranchStackStoreTransaction,
) => Promise<GitBranchStackOperation>;

export function createGitBranchStackRestackStarter(dependencies: {
  store: GitBranchStackStore;
  planner: Planner;
  createBackups: OperationState["createBackups"];
  persistOperation: OperationState["persistOperation"];
  runSteps: RunSteps;
}) {
  return async function startBranchStackRestack(input: unknown) {
    const request = gitBranchStackStartRestackRequestSchema.parse(input);
    const { repository, repositoryId, scope } = await dependencies.planner.context(request);
    return await dependencies.store.withLock(scope, async (tx) => {
      const record = await tx.read();
      if (record.operation && !["completed", "aborted"].includes(record.operation.status))
        throw new Error("A branch restack is already active.");
      if (request.plan.repositoryId !== repositoryId)
        throw new Error("The repository changed since the preview. Refresh and try again.");
      const current = await dependencies.planner.plan(
        repository,
        request,
        record,
        request.plan.rootBranch,
      );
      if (JSON.stringify(current) !== JSON.stringify(request.plan))
        throw new Error(
          "The stack graph, refs or worktree state changed since the preview. Refresh and try again.",
        );
      let operation = gitBranchStackStoredOperationSchema.parse({
        operationId: randomUUID(),
        status: "running",
        plan: current,
        stepIndex: 0,
        existingWorktreeBranches: current.steps
          .filter((step) => step.worktreePath)
          .map((step) => step.branch),
        worktreePath: null,
        temporaryWorktree: false,
        completedHeads: [],
        cleanupWorktrees: [],
        backups: [],
        message: "Saving recovery refs before restacking.",
        updatedAt: new Date().toISOString(),
      });
      let nextRecord = await dependencies.persistOperation(tx, record, operation);
      operation = await dependencies.createBackups(repository, operation, tx);
      nextRecord = { ...nextRecord, operation };
      return await dependencies.runSteps(repository, request, scope, nextRecord, operation, tx);
    });
  };
}
