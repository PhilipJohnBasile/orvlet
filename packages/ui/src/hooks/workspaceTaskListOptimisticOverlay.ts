import { useMemo } from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { buildTaskEntityKey, buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { compareOrvletTaskListItems } from "@/lib/taskListOrdering.js";
import { mergeTaskWithOptimisticMeta } from "@/lib/orvletTaskMetaMerge.js";
import { selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { GroupedDraftTaskState } from "@/store/orvletSessionStoreTypes.js";
import { mergeTaskListMembershipFields } from "@/v4/taskListRowActivity.js";

export interface WorkspaceOptimisticTaskOverlay {
  activeTaskId: string | null;
  tasks: OrvletTaskMeta[];
  promotedGroupedDraftTaskByTaskId: Record<string, GroupedDraftTaskState>;
}

type WorkspaceTaskListSortBy = "created" | "updated";

interface WorkspaceOptimisticScope {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
}

export function mergeWorkspaceTaskListItemsWithOptimistic(params: {
  items: readonly OrvletTaskMeta[];
  optimisticTasks: readonly OrvletTaskMeta[];
  activeTaskId: string | null;
  sortBy: WorkspaceTaskListSortBy;
  visibleLimit: number | null;
}): OrvletTaskMeta[] {
  const taskByKey = new Map(params.items.map((task) => [buildTaskEntityKey(task), task] as const));

  for (const optimisticTask of params.optimisticTasks) {
    const taskKey = buildTaskEntityKey(optimisticTask);
    const existingTask = taskByKey.get(taskKey);
    if (!existingTask && optimisticTask.taskId !== params.activeTaskId) {
      continue;
    }

    // workspace task The list of server end queries may be later than the first launch optimistic Write back.
    // If you write directly query cache The old meta, The new task is first on top, then the old updatedAt/title Press back down.
    // This is the only task that is visible and the current active task of optimistic meta Move back and keep the real list members’ boundaries.
    taskByKey.set(
      taskKey,
      existingTask
        ? mergeTaskListMembershipFields(existingTask, {
            ...mergeTaskWithOptimisticMeta(existingTask, optimisticTask),
            // unreadAt It belongs query cache of membership The field, the right key menu is written
            // legacy optimistic task Only compatible with old consumers, not reverse coverage query field overlay.
            // Otherwise open task The read overlay or after failure rollback It will be returned to the old value.
            unreadAt: existingTask.unreadAt,
          })
        : optimisticTask,
    );
  }

  const sortedItems = [...taskByKey.values()].sort((left, right) =>
    compareOrvletTaskListItems(left, right, params.sortBy),
  );
  return params.visibleLimit === null ? sortedItems : sortedItems.slice(0, params.visibleLimit);
}

export function useWorkspaceTaskOptimisticOverlayByWorkspaceKey(
  workspaceTabs: WorkspaceTabState[],
): Map<string, WorkspaceOptimisticTaskOverlay> {
  const workspaceScopeSignature = JSON.stringify(
    workspaceTabs
      .map((tab) => ({
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
        workspaceKey: buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity),
      }))
      .sort((left, right) => left.workspaceKey.localeCompare(right.workspaceKey)),
  );
  const workspaceScopes = useMemo(
    () => JSON.parse(workspaceScopeSignature) as WorkspaceOptimisticScope[],
    [workspaceScopeSignature],
  );
  const optimisticTaskListSignature = useOrvletSessionStore((state) =>
    JSON.stringify(
      workspaceScopes.map((scope) => {
        const workspaceState = selectWorkspaceOrvletState(
          state,
          scope.workspacePath,
          scope.workspaceIdentity,
        );
        return [
          scope.workspaceKey,
          workspaceState.activeTaskId,
          Object.values(workspaceState.optimisticTaskListByTaskId)
            .map((task) => {
              const promotedDraft = workspaceState.promotedGroupedDraftTaskByTaskId[task.taskId];
              return [
                task.taskId,
                task.title,
                task.createdAt,
                task.updatedAt,
                task.status,
                task.unreadAt,
                task.provider,
                task.model,
                promotedDraft?.createdAt,
                promotedDraft?.placement.type,
                promotedDraft?.placement.type === "group" ? promotedDraft.placement.groupId : null,
              ];
            })
            .sort(([leftTaskId], [rightTaskId]) =>
              String(leftTaskId).localeCompare(String(rightTaskId)),
            ),
        ] as const;
      }),
    ),
  );

  return useMemo(() => {
    const state = useOrvletSessionStore.getState();
    return new Map<string, WorkspaceOptimisticTaskOverlay>(
      workspaceScopes.map((scope) => {
        const workspaceState = selectWorkspaceOrvletState(
          state,
          scope.workspacePath,
          scope.workspaceIdentity,
        );
        return [
          scope.workspaceKey,
          {
            activeTaskId: workspaceState.activeTaskId,
            tasks: Object.values(workspaceState.optimisticTaskListByTaskId),
            promotedGroupedDraftTaskByTaskId: workspaceState.promotedGroupedDraftTaskByTaskId,
          },
        ];
      }),
    );
  }, [optimisticTaskListSignature, workspaceScopes]);
}
