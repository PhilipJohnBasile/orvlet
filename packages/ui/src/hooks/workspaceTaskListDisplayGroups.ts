import type { OrvletTaskMeta } from "@orvlet/shared";
import type { CachedTaskListResult } from "@/lib/taskQueryCache.js";
import {
  mergeWorkspaceTaskListItemsWithOptimistic,
  type WorkspaceOptimisticTaskOverlay,
} from "@/hooks/workspaceTaskListOptimisticOverlay.js";
import { areTaskListItemsEquivalent } from "@/hooks/workspaceTaskListRefreshSignatures.js";
import { countLiveWorkflowRuns } from "@/lib/workflowRunLine.js";
import { getTaskListRowActivity } from "@/v4/taskListRowActivity.js";
import {
  summarizeWorktreeAgents,
  type WorktreeAgentOverlap,
} from "@/workspace-grouped-tasks/worktreeAgents.js";

interface WorkspaceTaskListDisplayConfig {
  scope: {
    workspacePath: string;
    workspaceIdentity?: string;
  };
  workspaceKey: string;
  visibleLimit: number;
  queryKey: string;
}

export interface WorkspaceTaskListGroup {
  workspacePath: string;
  workspaceIdentity?: string;
  items: OrvletTaskMeta[];
  total: number;
  hasMore: boolean;
  hasUnread: boolean;
  /** Count of running tasks in the group: pulsing indicator next to the group header when the project is selected. */
  liveWorkflowCount: number;
  /** Agents working in this worktree now (row 2563), across the whole loaded list. */
  runningAgentCount: number;
  /** Files more than one working agent changed in this worktree (row 2563). */
  agentOverlaps: WorktreeAgentOverlap[];
}

export function buildWorkspaceTaskListDisplayGroups(params: {
  queryConfigs: WorkspaceTaskListDisplayConfig[];
  resultsByQueryKey: Record<string, CachedTaskListResult>;
  taskMetaByEntityKey: Record<string, OrvletTaskMeta>;
  taskUnreadOverlayByEntityKey: Record<string, number | null>;
  optimisticTaskOverlayByWorkspaceKey: Map<string, WorkspaceOptimisticTaskOverlay>;
  previousGroupsByWorkspaceKey: Map<string, WorkspaceTaskListGroup>;
  sortBy: "created" | "updated";
  /** Recent file edits per task from the Local Host's activity ledger (row 2563). */
  recentFileEditsByTaskId?: Readonly<Record<string, readonly string[]>>;
}): {
  groups: WorkspaceTaskListGroup[];
  cache: Map<string, WorkspaceTaskListGroup>;
} {
  const cache = new Map<string, WorkspaceTaskListGroup>();
  const groups = params.queryConfigs.map<WorkspaceTaskListGroup>((config) => {
    const cachedResult = params.resultsByQueryKey[config.queryKey];
    const previousGroup = params.previousGroupsByWorkspaceKey.get(config.workspaceKey);
    if (!cachedResult && previousGroup) {
      // Changing the workspace visible limit from 5 to 10/15 creates a new limit cache key.
      // On the new key's first calculation, reuse the previous snapshot and trim it to the target limit to avoid task row flicker;
      // Reverting to 5 will not briefly show more tasks.
      const placeholderItems = previousGroup.items.slice(0, config.visibleLimit);
      const placeholderHasMore = previousGroup.total > placeholderItems.length;
      const placeholderGroup =
        placeholderItems.length === previousGroup.items.length &&
        previousGroup.hasMore === placeholderHasMore &&
        previousGroup.workspacePath === config.scope.workspacePath &&
        previousGroup.workspaceIdentity === config.scope.workspaceIdentity
          ? previousGroup
          : {
              ...previousGroup,
              workspacePath: config.scope.workspacePath,
              workspaceIdentity: config.scope.workspaceIdentity,
              items: placeholderItems,
              hasMore: placeholderHasMore,
            };
      cache.set(config.workspaceKey, placeholderGroup);
      return placeholderGroup;
    }

    const displayResult = cachedResult;
    const cachedItems =
      displayResult?.taskKeys
        .map((taskKey) => params.taskMetaByEntityKey[taskKey])
        .filter((task): task is OrvletTaskMeta => Boolean(task)) ?? [];
    const optimisticOverlay = params.optimisticTaskOverlayByWorkspaceKey.get(config.workspaceKey);
    const items = mergeWorkspaceTaskListItemsWithOptimistic({
      items: cachedItems,
      optimisticTasks: optimisticOverlay?.tasks ?? [],
      activeTaskId: optimisticOverlay?.activeTaskId ?? null,
      sortBy: params.sortBy,
      visibleLimit: config.visibleLimit,
    });
    const total = Math.max(displayResult?.total ?? cachedItems.length, items.length);
    const hasUnread =
      items.some((task) => typeof task.unreadAt === "number") ||
      (displayResult?.unreadTaskKeys ?? []).some(
        (taskKey) => params.taskUnreadOverlayByEntityKey[taskKey] !== null,
      );
    const liveWorkflowCount = items.reduce(
      (count, task) =>
        count + countLiveWorkflowRuns(getTaskListRowActivity(task)?.workflowActivity),
      0,
    );
    const agentSummary = summarizeWorktreeAgents(
      [...cachedItems, ...(optimisticOverlay?.tasks ?? [])],
      { recentFileEditsByTaskId: params.recentFileEditsByTaskId },
    );
    const nextGroup = {
      workspacePath: config.scope.workspacePath,
      workspaceIdentity: config.scope.workspaceIdentity,
      items,
      total,
      hasMore: Math.max(total, items.length) > items.length,
      hasUnread,
      liveWorkflowCount,
      runningAgentCount: agentSummary.runningAgentCount,
      agentOverlaps: agentSummary.overlaps,
    };
    if (
      previousGroup &&
      previousGroup.workspacePath === nextGroup.workspacePath &&
      previousGroup.workspaceIdentity === nextGroup.workspaceIdentity &&
      previousGroup.total === nextGroup.total &&
      previousGroup.hasMore === nextGroup.hasMore &&
      previousGroup.hasUnread === nextGroup.hasUnread &&
      previousGroup.liveWorkflowCount === nextGroup.liveWorkflowCount &&
      previousGroup.runningAgentCount === nextGroup.runningAgentCount &&
      previousGroup.agentOverlaps.length === nextGroup.agentOverlaps.length &&
      previousGroup.agentOverlaps.every(
        (overlap, index) =>
          overlap.path === nextGroup.agentOverlaps[index]?.path &&
          overlap.taskIds.join("\u0000") === nextGroup.agentOverlaps[index]?.taskIds.join("\u0000"),
      ) &&
      areTaskListItemsEquivalent(previousGroup.items, nextGroup.items)
    ) {
      cache.set(config.workspaceKey, previousGroup);
      return previousGroup;
    }

    // Adding a workspace or dragging the weight row only changes the workspace when the container order changes,
    // Rebuilding all groups/items every time gives memoized row components new references, making the whole sidebar appear updated.
    // Compare by workspaceKey for placeholder display, allowing only new or genuinely changed workspaces to proceed with optimistic loading.
    cache.set(config.workspaceKey, nextGroup);
    return nextGroup;
  });

  return { groups, cache };
}
