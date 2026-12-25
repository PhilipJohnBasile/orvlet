// Archive from the task header menu (specs/workbench-discovery-ui.md): after the header's own
// confirmation, the archive goes through the task's workspace service and then joins the same
// closed-task stack and Undo toast as a sidebar archive. A failed archive is reported, never
// recorded as archived.
import type { OrvletTaskMeta } from "@orvlet/shared";
import type { TaskMutationTarget } from "@/sidebar-tasks/taskMutations.js";

export interface HeaderTaskArchiveScope {
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
}

/** The mutation target of an archived header task, keeping the header's workspace route. */
export function headerArchiveTarget(meta: OrvletTaskMeta, scope: HeaderTaskArchiveScope): TaskMutationTarget {
  const workspaceIdentity = scope.workspaceIdentity?.trim() ? scope.workspaceIdentity : meta.workspaceIdentity;
  return {
    task: { ...meta, ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}) },
    ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
  };
}

export async function archiveTaskFromHeader(params: {
  archive: () => Promise<OrvletTaskMeta>;
  scope: HeaderTaskArchiveScope;
  /** Header cache updates for the archived task. */
  onArchived: (meta: OrvletTaskMeta) => void;
  /** The sidebar owner's closed-task stack and Undo toast. */
  afterArchived: (archived: readonly TaskMutationTarget[]) => void;
  onFailed: (error: unknown) => void;
}): Promise<OrvletTaskMeta | null> {
  let meta: OrvletTaskMeta;
  try {
    meta = await params.archive();
  } catch (error) {
    params.onFailed(error);
    return null;
  }
  params.onArchived(meta);
  params.afterArchived([headerArchiveTarget(meta, params.scope)]);
  return meta;
}
