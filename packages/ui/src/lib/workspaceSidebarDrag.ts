import type { WorkspaceTabState } from "@/store/tabStore.js";
import type { SortingStrategy } from "@dnd-kit/sortable";
import { clearTaskParent, normalizeChildOrder, setTaskParent, type TaskTreeNode } from "./taskParentTree.js";

// The project line may be up to hundreds of pixels when it starts, but the tracking vision is only retained h-8 The project head.
// Brother’s assignment must be fixed after full collection 32px Calculation, cannot be used dnd-kit The cache is high.
const WORKSPACE_DRAG_COLLAPSED_ROW_HEIGHT = 32;

function resolveWorkspaceDragSiblingDisplacement(params: {
  activeIndex: number;
  index: number;
  itemGap: number;
  overIndex: number;
}): number {
  const displacement = WORKSPACE_DRAG_COLLAPSED_ROW_HEIGHT + Math.max(0, params.itemGap);
  if (params.index < params.activeIndex && params.index >= params.overIndex) {
    return displacement;
  }
  if (params.index > params.activeIndex && params.index <= params.overIndex) {
    return -displacement;
  }
  return 0;
}

function getWorkspaceDragItemGap(
  rects: Parameters<SortingStrategy>[0]["rects"],
  index: number,
  activeIndex: number,
): number {
  const currentRect = rects[index];
  if (!currentRect) {
    return 0;
  }
  if (activeIndex < index) {
    const previousRect = rects[index - 1];
    return previousRect ? currentRect.top - previousRect.bottom : 0;
  }
  const nextRect = rects[index + 1];
  return nextRect ? nextRect.top - currentRect.bottom : 0;
}

export const workspaceVerticalListSortingStrategy: SortingStrategy = ({
  activeIndex,
  activeNodeRect,
  index,
  overIndex,
  rects,
}) => {
  const activeRect = rects[activeIndex] ?? activeNodeRect;
  if (!activeRect) {
    return null;
  }

  if (index === activeIndex) {
    const overRect = rects[overIndex];
    return overRect
      ? {
          x: 0,
          y:
            activeIndex < overIndex
              ? overRect.bottom - activeRect.bottom
              : overRect.top - activeRect.top,
          scaleX: 1,
          scaleY: 1,
        }
      : null;
  }

  return {
    x: 0,
    y: resolveWorkspaceDragSiblingDisplacement({
      activeIndex,
      index,
      itemGap: getWorkspaceDragItemGap(rects, index, activeIndex),
      overIndex,
    }),
    scaleX: 1,
    scaleY: 1,
  };
};

export function resolveWorkspaceDragExpanded(params: {
  activeDragId: string | null;
  expanded: boolean;
  tabId: string;
}): boolean {
  return params.expanded && params.activeDragId !== params.tabId;
}

export function resolveWorkspaceDragGlobalIndices(params: {
  activeId: string;
  overId: string;
  projectTabs: readonly WorkspaceTabState[];
  workspaceTabs: readonly WorkspaceTabState[];
}): { fromIndex: number; toIndex: number } | null {
  const projectFromIndex = params.projectTabs.findIndex((tab) => tab.id === params.activeId);
  const projectToIndex = params.projectTabs.findIndex((tab) => tab.id === params.overId);
  if (projectFromIndex === -1 || projectToIndex === -1) {
    return null;
  }

  const fromIndex = params.workspaceTabs.findIndex((tab) => tab.id === params.activeId);
  const targetTab = params.projectTabs[projectToIndex];
  const toIndex = targetTab ? params.workspaceTabs.findIndex((tab) => tab.id === targetTab.id) : -1;
  return fromIndex === -1 || toIndex === -1 ? null : { fromIndex, toIndex };
}

/**
 * One Move up / Move down step for a project row (row 2242): swap with the neighbouring project,
 * skipping any conversation workspaces between them. Returns the all-workspace indices for
 * `reorderWorkspaceTabs`, or null when the project is unknown or already at that end.
 */
export function resolveProjectReorderStep(params: {
  tabId: string;
  direction: "up" | "down";
  projectTabs: readonly WorkspaceTabState[];
  workspaceTabs: readonly WorkspaceTabState[];
}): { fromIndex: number; toIndex: number } | null {
  const projectIndex = params.projectTabs.findIndex((tab) => tab.id === params.tabId);
  if (projectIndex === -1) return null;
  const neighbor = params.projectTabs[projectIndex + (params.direction === "up" ? -1 : 1)];
  if (!neighbor) return null;
  const fromIndex = params.workspaceTabs.findIndex((tab) => tab.id === params.tabId);
  const toIndex = params.workspaceTabs.findIndex((tab) => tab.id === neighbor.id);
  return fromIndex === -1 || toIndex === -1 ? null : { fromIndex, toIndex };
}

export type TaskDropIntent =
  | { kind: "none" }
  | { kind: "reparent"; parentId: string }
  | { kind: "promote" }
  | { kind: "reorder"; beforeId: string | null };

/**
 * Row 2711: resolve a task-row drop. `zone` is the vertical third of the target row hit.
 * Middle re-parents; top/bottom reorder siblings; dropping a child on its project header promotes it.
 */
export function resolveTaskDropIntent(params: {
  tasks: readonly TaskTreeNode[];
  childOrder: Readonly<Record<string, readonly string[]>>;
  activeId: string;
  target: { kind: "task"; id: string; zone: "before" | "middle" | "after" } | { kind: "projectHeader" };
  requesterOwner?: string;
}): TaskDropIntent {
  const { tasks, activeId, requesterOwner } = params;
  const none: TaskDropIntent = { kind: "none" };
  if (params.target.kind === "projectHeader") {
    const r = clearTaskParent({ tasks, childOrder: params.childOrder, taskId: activeId, requesterOwner });
    return r.ok ? { kind: "promote" } : none;
  }
  const { id, zone } = params.target;
  const active = tasks.find((t) => t.id === activeId);
  const over = tasks.find((t) => t.id === id);
  if (!active || !over || activeId === id) return none;
  if (zone === "middle") {
    const r = setTaskParent({ tasks, childOrder: params.childOrder, taskId: activeId, parentId: id, requesterOwner });
    return r.ok ? { kind: "reparent", parentId: id } : none;
  }
  if (!active.parentId || active.parentId !== over.parentId) return none;
  const order = normalizeChildOrder(tasks, params.childOrder)[active.parentId] ?? [];
  const without = order.filter((x) => x !== activeId);
  const at = without.indexOf(id);
  if (at === -1) return none;
  return { kind: "reorder", beforeId: zone === "before" ? id : (without[at + 1] ?? null) };
}
