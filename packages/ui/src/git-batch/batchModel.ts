import type { IGitService, IServiceAccessor } from "@orvlet/services";
import type { GitBatchAction, GitBatchPlan, GitBatchResult, GitBatchTarget } from "@orvlet/shared";
import { gitBatchPlanSchema, gitBatchResultSchema } from "@orvlet/shared";

export interface BatchTarget extends GitBatchTarget { label: string; isRemote: boolean }
export interface BatchOwnerState {
  baseServices: IServiceAccessor | null;
  sessionsById: Record<string, { services: IServiceAccessor }>;
  sessionIdByWorkspaceIdentity: Record<string, string>;
}
export function batchTargetKey(target: BatchTarget): string {
  return JSON.stringify([target.workspaceIdentity?.trim() || target.workspacePath, target.workspacePath, target.isRemote, target.remoteSessionId ?? ""]);
}
export function batchOwner(target: BatchTarget, state: BatchOwnerState): IGitService {
  if (!target.isRemote) {
    if (target.workspaceIdentity?.trim() || target.remoteSessionId) throw new Error("Remote workspace metadata cannot be routed to the local Host.");
    if (!state.baseServices) throw new Error("The local Host is unavailable.");
    return state.baseServices.gitService;
  }
  const mapped = target.workspaceIdentity ? state.sessionIdByWorkspaceIdentity[target.workspaceIdentity.trim()] : undefined;
  if (target.workspaceIdentity?.trim() && target.remoteSessionId && mapped !== target.remoteSessionId) throw new Error("The selected remote session changed. Refresh the repository list.");
  const id = target.remoteSessionId ?? mapped;
  if (!id || !state.sessionsById[id]) throw new Error("The selected remote Host is disconnected. No local fallback was used.");
  return state.sessionsById[id]!.services.gitService;
}
export function batchRequestTarget(target: BatchTarget): GitBatchTarget {
  return { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}), remoteName: target.remoteName ?? "origin" };
}
export interface BatchRow { target: BatchTarget; inspectedOwner?: IGitService; plan?: GitBatchPlan; error?: string; operationError?: string; result?: GitBatchResult; pending?: boolean }
export function batchError(error: unknown): string { return error instanceof Error ? error.message.slice(0, 2048) : "The repository operation failed."; }
/** No aggregate rejection erases another repository's result, and there are no retries. */
export async function executeSelectedBatch(input: {
  rows: BatchRow[]; action: GitBatchAction;
  owner: (target: BatchTarget) => IGitService;
  blocked: (target: BatchTarget) => boolean;
  publish: (key: string, patch: Partial<BatchRow>) => void;
}) {
  for (const row of input.rows) {
    const key = batchTargetKey(row.target);
    input.publish(key, { pending: true, operationError: undefined, result: undefined });
    try {
      if (!row.plan) throw new Error("Inspect this repository before running a batch action.");
      if (input.blocked(row.target)) throw new Error("A task in this workspace is running. Retry explicitly after it finishes.");
      const owner = input.owner(row.target);
      if (row.inspectedOwner !== owner) throw new Error("The owning Host changed since inspection. Refresh the preview.");
      const plan = gitBatchPlanSchema.parse(row.plan);
      if (JSON.stringify(plan.target) !== JSON.stringify(gitBatchPlanSchema.shape.target.parse(batchRequestTarget(row.target))))
        throw new Error("The inspected target differs from the selected repository. Refresh the preview.");
      const result = gitBatchResultSchema.parse(await owner.runBatchRepository({ ...batchRequestTarget(row.target), action: input.action,
        expectedRepositoryId: plan.repositoryId, expectedStateHash: plan.stateHash }));
      if (result.action !== input.action || result.repositoryId !== plan.repositoryId)
        throw new Error("The operation receipt did not match the selected repository and action. Inspect before retrying.");
      input.publish(key, { result });
      if (input.owner(row.target) !== owner) throw new Error("The owning Host changed during the request. Its outcome is uncertain; inspect before retrying.");
    } catch (error) { input.publish(key, { operationError: batchError(error) }); }
    finally { input.publish(key, { pending: false }); }
  }
}
