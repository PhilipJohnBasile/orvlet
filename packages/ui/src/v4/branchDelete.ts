// Delete one branch task of a fork family from the branch tree (specs/tree-of-thought-explorer.md, row 2678).
// The delete is the sidebar's recoverable task delete in the branch's own workspace; the tree is read again by the caller.
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService, OrvletTaskMeta } from "@orvlet/shared";
import { deleteTaskTarget, type TaskMutationTarget } from "@/sidebar-tasks/taskMutations.js";

export interface BranchDeleteScope {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
}

/** The mutation target of a branch: only the fields the delete reads (id, title and the workspace route). */
export function branchDeleteTarget(branch: { sessionId: string; title: string }, scope: BranchDeleteScope): TaskMutationTarget {
  const task = {
    taskId: branch.sessionId,
    title: branch.title,
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity?.trim() ? { workspaceIdentity: scope.workspaceIdentity } : {}),
  } as OrvletTaskMeta;
  return { task, ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}) };
}

export async function deleteBranchTask(
  branch: { sessionId: string; title: string },
  scope: BranchDeleteScope,
  services: IServiceAccessor,
  platform: Pick<IPlatformService, "purgeLocalStorageResidue" | "trashTaskRecord"> | null | undefined,
  deleteTarget: typeof deleteTaskTarget = deleteTaskTarget,
): Promise<void> {
  await deleteTarget(branchDeleteTarget(branch, scope), services, platform ?? null);
}
