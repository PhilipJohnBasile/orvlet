// Undo for "Delete collection (keep tasks)" (specs/sidebar-organization.md, "Undo"): recreate a
// collection with the same title and color and put the former members back. The new collection
// has a new id; its drag position is not restored.
import type { IOrvletTaskService, OrvletTaskGroupColor } from "@orvlet/services";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { runBulkTaskAction } from "@/sidebar-tasks/bulkTaskActions.js";
import { showSidebarUndoToast } from "@/sidebar-tasks/sidebarUndo.js";

export interface RemovedCollection {
  title: string;
  color: OrvletTaskGroupColor;
  members: ReadonlyArray<{ taskId: string; workspacePath: string; workspaceIdentity?: string }>;
}

export async function restoreRemovedCollection(
  collection: RemovedCollection,
  taskService: Pick<IOrvletTaskService, "createTaskGroup" | "setTaskCollection">,
): Promise<{ restored: number; failed: number }> {
  const group = await taskService.createTaskGroup({ title: collection.title, color: collection.color });
  // Collections hold local task-index rows only; remote members cannot be put back.
  const local = collection.members.filter((member) => !member.workspaceIdentity?.trim());
  const result = await runBulkTaskAction(local, (member) =>
    taskService.setTaskCollection({ workspacePath: member.workspacePath, taskId: member.taskId, groupId: group.id }),
  );
  return {
    restored: result.succeeded.length,
    failed: result.failed.length + collection.members.length - local.length,
  };
}

export function offerCollectionRemovalUndo(params: {
  collection: RemovedCollection;
  taskService: Pick<IOrvletTaskService, "createTaskGroup" | "setTaskCollection">;
  intl: IntlInstance;
  onRestored: () => void;
}): void {
  const { intl } = params;
  showSidebarUndoToast({
    kind: "collection-delete",
    message: intl.formatMessage({ id: "taskList.collectionDeleted" }, { title: params.collection.title }),
    undoLabel: intl.formatMessage({ id: "taskList.undo" }),
    undoFailedMessage: intl.formatMessage({ id: "taskList.undoFailed" }),
    inverse: async () => {
      const result = await restoreRemovedCollection(params.collection, params.taskService);
      params.onRestored();
      if (result.failed > 0) throw new Error("Some tasks could not be restored");
    },
  });
}
