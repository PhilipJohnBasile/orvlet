import { create } from "zustand";
import type { OrvletGroupedTaskViewStructure, OrvletTaskGroupColor } from "@orvlet/services";
import { CRON_DEFAULT_GROUP_ID } from "@orvlet/shared";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";

/** A collection as task rows and menus see it (specs/sidebar-organization.md). */
export interface TaskCollectionSummary {
  id: string;
  title: string;
  color: OrvletTaskGroupColor;
  /** Scheduled is maintained by automations and cannot be a Move target. */
  readOnly: boolean;
}

interface TaskCollectionState {
  collections: TaskCollectionSummary[];
  /** buildTaskEntityKey(task) → collection id. */
  collectionIdByTaskKey: Record<string, string>;
  /** Child collection id → parent collection id (one level, specs/nested-collections.md). */
  parentIdByCollectionId: Record<string, string>;
  replaceFromStructure: (structure: OrvletGroupedTaskViewStructure) => void;
}

/**
 * Read-only projection of collection membership for task-row chips and menus. The sidebar refreshes it from
 * listGroupedTaskViewStructure; the repository (tasks-index.sqlite) remains the single owner of the data.
 */
export const useTaskCollectionStore = create<TaskCollectionState>((set) => ({
  collections: [],
  collectionIdByTaskKey: {},
  parentIdByCollectionId: {},
  replaceFromStructure: (structure) => {
    const collections = structure.groups.map((group) => ({
      id: group.id,
      // Stored title; the interface resolves Scheduled and the legacy idle-time name with getTaskGroupDisplayTitle.
      title: group.title,
      color: group.color,
      readOnly: group.id === CRON_DEFAULT_GROUP_ID,
    }));
    const collectionIdByTaskKey: Record<string, string> = {};
    for (const member of structure.members) {
      collectionIdByTaskKey[
        buildTaskEntityKey({
          taskId: member.taskId,
          workspacePath: member.workspacePath,
          workspaceIdentity: member.workspaceIdentity,
        })
      ] = member.groupId;
    }
    const parentIdByCollectionId = Object.fromEntries(structure.groupParents.map((entry) => [entry.groupId, entry.parentGroupId]));
    set({ collections, collectionIdByTaskKey, parentIdByCollectionId });
  },
}));

export function selectTaskCollection(
  state: Pick<TaskCollectionState, "collections" | "collectionIdByTaskKey">,
  taskEntityKey: string,
): TaskCollectionSummary | undefined {
  const collectionId = state.collectionIdByTaskKey[taskEntityKey];
  return collectionId ? state.collections.find((item) => item.id === collectionId) : undefined;
}
