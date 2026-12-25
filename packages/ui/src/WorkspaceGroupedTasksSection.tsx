/* eslint-disable max-lines -- The top grouped task The container remains focused on remote maintenance workspace service to analyze, group The menu, task Menu and lists rewrite; subline and pure helper has been dissolved workspace-grouped-tasks The catalogue. */
import { markTaskUnreadByHand } from "@/store/unreadVisitStore.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  filterGroupedViewBySpace,
  findActiveSpace,
  useSidebarSpacesStore,
} from "@/sidebar-tasks/spaces.js";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import type {
  CollisionDetection,
  DragCancelEvent,
  DragEndEvent,
  DragMoveEvent,
  DragOverEvent,
  DragStartEvent,
  DropAnimation,
} from "@dnd-kit/core";
import type { OrvletGroupedTaskView, OrvletTaskGroupColor } from "@orvlet/services";
import { CRON_DEFAULT_GROUP_ID, type OrvletTaskMeta } from "@orvlet/shared";
import { createPortal } from "react-dom";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { TaskRenameDialog } from "@/TaskRenameDialog.js";
import { shouldHideGroupedTaskContent, useGroupedTaskView } from "@/hooks/useGroupedTaskView.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { getPathLeaf } from "@/lib/path.js";
import { resolveTaskFileTreeTargetFromTabs } from "@/lib/taskFileTreeTarget.js";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { buildWorkspaceServiceLookup } from "@/lib/workspaceServiceResolver.js";
import { applyTaskQueryCacheMutation } from "@/store/taskQueryCacheStore.js";
import { useRemotePinnedTaskStore } from "@/store/remotePinnedTaskStore.js";
import { useRemoteTimelineTaskStore } from "@/store/remoteTimelineTaskStore.js";
import { bumpTaskListMembershipVersion } from "@/v4/taskListMembershipVersion.js";
import { nestCollectionNodes } from "@/workspace-grouped-tasks/nesting.js";
import { useTaskCollectionStore } from "@/store/taskCollectionStore.js";
import { GroupItem, GroupedTaskItem } from "@/workspace-grouped-tasks/items.js";
import { GroupDragOverlay } from "@/workspace-grouped-tasks/group-drag-overlay.js";
import { VirtualizedGroupedTopLevelList } from "@/workspace-grouped-tasks/virtualized-top-level-list.js";
import { GroupedDraftTaskRow } from "@/workspace-grouped-tasks/draft-task-row.js";
import { StickyGroupHeader } from "@/workspace-grouped-tasks/sticky-group-header.js";
import { useProjectPrefs } from "@/hooks/useProjectPrefs.js";
import { orderProjects } from "@/lib/projectPrefs.js";
import type { NewTaskProjectChoice } from "@/workspace-grouped-tasks/new-task-project-menu.js";
import { isWorkspaceReadOnly } from "@/store/tabStore.js";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import {
  findTaskInGroupedView,
  filterGroupedViewByTaskKeys,
  getGroupedTaskGroupIds,
  moveGroupAroundTopLevelNode,
  moveTaskByMenu,
  moveTaskToTopByMenu,
  moveTaskToGroupEnd,
  moveTaskToGroupStart,
  moveTaskToRootAroundGroup,
  moveTaskOverTask,
  replaceTaskInGroupedView,
  resolveGroupedDraftTaskPlacementForTask,
  taskKey,
} from "@/workspace-grouped-tasks/shared.js";
import type { TaskGroupMenuItem } from "@/workspace-grouped-tasks/shared.js";
import type { WorkbenchSessionDragPayload } from "@/v4/workbenchDragDrop.js";
import {
  cancelWorkbenchPointerDrag,
  finishWorkbenchPointerDrag,
  updateWorkbenchPointerDrag,
} from "@/v4/workbenchPointerDragDrop.js";
import {
  createWorkbenchPointerPositionTracker,
  type WorkbenchPointerPositionTracker,
} from "@/v4/workbenchPointerPositionTracker.js";

function findNearestScrollableAncestor(element: HTMLElement): HTMLElement | null {
  let current = element.parentElement;
  while (current) {
    const style = window.getComputedStyle(current);
    const canScrollY =
      /(auto|scroll)/.test(style.overflowY) && current.scrollHeight > current.clientHeight;
    if (canScrollY) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function areTaskGroupMenuItemsEqual(
  left: readonly TaskGroupMenuItem[],
  right: readonly TaskGroupMenuItem[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (item, index) =>
        item.id === right[index]?.id &&
        item.title === right[index]?.title &&
        item.color === right[index]?.color,
    )
  );
}

function areStringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function getGroupedTaskDragTaskKey(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const data = value as { type?: unknown; taskKey?: unknown };
  return data.type === "grouped-task" && typeof data.taskKey === "string" ? data.taskKey : null;
}

function getGroupedTaskDragGroupId(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const data = value as { type?: unknown; groupId?: unknown };
  return data.type === "grouped-group" && typeof data.groupId === "string" ? data.groupId : null;
}

function getGroupedTaskDragType(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const data = value as { type?: unknown };
  return typeof data.type === "string" ? data.type : null;
}

function getGroupedGroupOverGroupId(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const data = value as { type?: unknown; groupId?: unknown };
  return data.type === "grouped-group-over" && typeof data.groupId === "string"
    ? data.groupId
    : null;
}

function getGroupedTaskCollapsedOverGroupId(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const data = value as { type?: unknown; groupId?: unknown };
  return data.type === "grouped-collapsed-group" && typeof data.groupId === "string"
    ? data.groupId
    : null;
}

function getGroupedTaskHeaderOverGroupId(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const data = value as { type?: unknown; groupId?: unknown };
  return data.type === "grouped-expanded-group-header" && typeof data.groupId === "string"
    ? data.groupId
    : null;
}

function getGroupedTaskFooterOverGroupId(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const data = value as { type?: unknown; groupId?: unknown };
  return data.type === "grouped-expanded-group-footer" && typeof data.groupId === "string"
    ? data.groupId
    : null;
}

function getGroupedTaskEmptyOverGroupId(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const data = value as { type?: unknown; groupId?: unknown };
  return data.type === "grouped-empty-drop-zone" && typeof data.groupId === "string"
    ? data.groupId
    : null;
}

type GroupedTaskDragDirectionPosition = "before" | "after";

const groupedTaskCollisionDetection: CollisionDetection = (args) => {
  const activeType = getGroupedTaskDragType(args.active.data.current);
  const droppableContainers =
    activeType === "grouped-group"
      ? args.droppableContainers.filter((container) => {
          const type = getGroupedTaskDragType(container.data.current);
          return type === "grouped-task" || type === "grouped-group-over";
        })
      : args.droppableContainers.filter(
          (container) => getGroupedTaskDragType(container.data.current) !== "grouped-group-over",
        );
  return closestCenter({
    ...args,
    droppableContainers,
  });
};

function getGroupedTaskOverTaskPreviewView(
  view: OrvletGroupedTaskView,
  event: DragOverEvent,
  position: GroupedTaskDragDirectionPosition,
): OrvletGroupedTaskView {
  const activeTaskKey = getGroupedTaskDragTaskKey(event.active.data.current);
  const overTaskKey = getGroupedTaskDragTaskKey(event.over?.data.current);
  if (!activeTaskKey || !overTaskKey || activeTaskKey === overTaskKey) {
    return view;
  }
  return moveTaskOverTask(view, {
    activeTaskKey,
    overTaskKey,
    position,
  });
}

function getGroupedTaskOverCollapsedGroupPreviewView(
  view: OrvletGroupedTaskView,
  event: DragOverEvent,
  position: GroupedTaskDragDirectionPosition,
): OrvletGroupedTaskView {
  const activeTaskKey = getGroupedTaskDragTaskKey(event.active.data.current);
  const overGroupId = getGroupedTaskCollapsedOverGroupId(event.over?.data.current);
  if (!activeTaskKey || !overGroupId) {
    return view;
  }
  return moveTaskToRootAroundGroup(view, {
    activeTaskKey,
    groupId: overGroupId,
    position,
  });
}

function getGroupedTaskOverGroupHeaderPreviewView(
  view: OrvletGroupedTaskView,
  event: DragOverEvent,
  position: GroupedTaskDragDirectionPosition,
): OrvletGroupedTaskView {
  const activeTaskKey = getGroupedTaskDragTaskKey(event.active.data.current);
  const overGroupId = getGroupedTaskHeaderOverGroupId(event.over?.data.current);
  if (!activeTaskKey || !overGroupId) {
    return view;
  }
  if (position === "before") {
    return moveTaskToRootAroundGroup(view, {
      activeTaskKey,
      groupId: overGroupId,
      position: "before",
    });
  }
  return moveTaskToGroupStart(view, {
    activeTaskKey,
    groupId: overGroupId,
  });
}

function getGroupedTaskOverGroupFooterPreviewView(
  view: OrvletGroupedTaskView,
  event: DragOverEvent,
  position: GroupedTaskDragDirectionPosition,
): OrvletGroupedTaskView {
  const activeTaskKey = getGroupedTaskDragTaskKey(event.active.data.current);
  const overGroupId = getGroupedTaskFooterOverGroupId(event.over?.data.current);
  if (!activeTaskKey || !overGroupId) {
    return view;
  }
  if (position === "before") {
    return moveTaskToGroupEnd(view, {
      activeTaskKey,
      groupId: overGroupId,
    });
  }
  return moveTaskToRootAroundGroup(view, {
    activeTaskKey,
    groupId: overGroupId,
    position: "after",
  });
}

function getGroupedTaskOverEmptyDropZonePreviewView(
  view: OrvletGroupedTaskView,
  event: DragOverEvent,
): OrvletGroupedTaskView {
  const activeTaskKey = getGroupedTaskDragTaskKey(event.active.data.current);
  const overGroupId = getGroupedTaskEmptyOverGroupId(event.over?.data.current);
  if (!activeTaskKey || !overGroupId) {
    return view;
  }
  return moveTaskToGroupStart(view, {
    activeTaskKey,
    groupId: overGroupId,
  });
}

function getGroupedGroupOverGroupPreviewView(
  view: OrvletGroupedTaskView,
  event: DragOverEvent,
  position: GroupedTaskDragDirectionPosition,
): OrvletGroupedTaskView {
  const activeGroupId = getGroupedTaskDragGroupId(event.active.data.current);
  const overGroupId = getGroupedGroupOverGroupId(event.over?.data.current);
  if (!activeGroupId || !overGroupId || activeGroupId === overGroupId) {
    return view;
  }
  return moveGroupAroundTopLevelNode(view, {
    activeGroupId,
    over: { type: "group", groupId: overGroupId },
    position,
  });
}

function getGroupedGroupOverTaskPreviewView(
  view: OrvletGroupedTaskView,
  event: DragOverEvent,
  position: GroupedTaskDragDirectionPosition,
): OrvletGroupedTaskView {
  const activeGroupId = getGroupedTaskDragGroupId(event.active.data.current);
  const overTaskKey = getGroupedTaskDragTaskKey(event.over?.data.current);
  if (!activeGroupId || !overTaskKey) {
    return view;
  }
  return moveGroupAroundTopLevelNode(view, {
    activeGroupId,
    over: { type: "task", taskKey: overTaskKey },
    position,
  });
}

function getGroupedTaskViewSignature(view: OrvletGroupedTaskView): string {
  return view.nodes
    .map((node) =>
      node.type === "task"
        ? `t:${taskKey(node.task)}`
        : `g:${node.group.id}[${node.tasks.map(taskKey).join(",")}]`,
    )
    .join("|");
}

type GroupedTaskLayoutRects = Map<
  string,
  {
    height: number;
    left: number;
    top: number;
  }
>;

const GROUPED_TASK_DROP_ANIMATION: DropAnimation = {
  duration: 150,
  easing: "cubic-bezier(0.2, 0, 0, 1)",
};
const GROUPED_TASK_AUTO_SCROLL_THRESHOLD = {
  x: 0.1,
  y: 0.1,
} as const;

function collectGroupedTaskLayoutRects(root: HTMLElement | null): GroupedTaskLayoutRects {
  const rects: GroupedTaskLayoutRects = new Map();
  if (!root) {
    return rects;
  }
  root.querySelectorAll<HTMLElement>("[data-grouped-layout-key]").forEach((element) => {
    const key = element.getAttribute("data-grouped-layout-key");
    if (!key) {
      return;
    }
    const rect = element.getBoundingClientRect();
    rects.set(`layout:${key}`, {
      height: rect.height,
      left: rect.left,
      top: rect.top,
    });
  });
  root.querySelectorAll<HTMLElement>("[data-grouped-task-key]").forEach((element) => {
    const key = element.getAttribute("data-grouped-task-key");
    if (!key) {
      return;
    }
    const rect = element.getBoundingClientRect();
    rects.set(`task:${key}`, {
      height: rect.height,
      left: rect.left,
      top: rect.top,
    });
  });
  return rects;
}

function measureGroupedTaskPreviewWidth(
  root: HTMLElement | null,
  targetTaskKey: string,
): number | null {
  if (!root) {
    return null;
  }
  const targetDomKey = encodeURIComponent(targetTaskKey);
  for (const element of root.querySelectorAll<HTMLElement>("[data-grouped-task-key]")) {
    if (element.getAttribute("data-grouped-task-key") === targetDomKey) {
      return element.getBoundingClientRect().width;
    }
  }
  return null;
}

function measureGroupedGroupPreviewWidth(
  root: HTMLElement | null,
  targetGroupId: string,
): number | null {
  if (!root) {
    return null;
  }
  for (const element of root.querySelectorAll<HTMLElement>("[data-grouped-group-item-id]")) {
    if (element.getAttribute("data-grouped-group-item-id") === targetGroupId) {
      return element.getBoundingClientRect().width;
    }
  }
  return null;
}

function resolveStickyGroupedTaskGroupId(root: HTMLElement | null): string | null {
  if (!root) {
    return null;
  }
  const scrollContainer = findNearestScrollableAncestor(root);
  if (!scrollContainer) {
    return null;
  }
  const containerTop = scrollContainer.getBoundingClientRect().top;
  let stickyGroupId: string | null = null;
  for (const element of root.querySelectorAll<HTMLElement>("[data-grouped-group-item-id]")) {
    const groupId = element.getAttribute("data-grouped-group-item-id");
    if (element.getAttribute("data-group-collapsed") === "true") {
      continue;
    }
    const header = groupId
      ? root.querySelector<HTMLElement>(`[data-grouped-group-header-id="${CSS.escape(groupId)}"]`)
      : null;
    if (!groupId || !header) {
      continue;
    }
    const groupRect = element.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const headerHeight = headerRect.height || 32;
    const headerHasScrolledPastTop = headerRect.top < containerTop - 0.5;
    const groupStillCoversTop = groupRect.bottom > containerTop + headerHeight + 0.5;
    if (headerHasScrolledPastTop && groupStillCoversTop) {
      stickyGroupId = groupId;
    }
  }
  return stickyGroupId;
}

function animateGroupedTaskLayoutFrom(
  root: HTMLElement | null,
  previousRects: GroupedTaskLayoutRects,
) {
  if (!root || previousRects.size === 0) {
    return;
  }
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return;
  }
  const selector = "[data-grouped-layout-key], [data-grouped-task-key]";
  root.querySelectorAll<HTMLElement>(selector).forEach((element) => {
    const layoutKey = element.getAttribute("data-grouped-layout-key");
    const taskKeyValue = element.getAttribute("data-grouped-task-key");
    const previousRect = layoutKey
      ? previousRects.get(`layout:${layoutKey}`)
      : taskKeyValue
        ? previousRects.get(`task:${taskKeyValue}`)
        : null;
    if (!previousRect) {
      return;
    }
    const nextRect = element.getBoundingClientRect();
    const deltaX = previousRect.left - nextRect.left;
    const deltaY = previousRect.top - nextRect.top;
    const deltaHeight = previousRect.height - nextRect.height;
    const shouldAnimateHeight = Boolean(layoutKey) && Math.abs(deltaHeight) >= 0.5;
    if (Math.abs(deltaX) < 0.5 && Math.abs(deltaY) < 0.5 && !shouldAnimateHeight) {
      return;
    }
    element.getAnimations().forEach((animation) => animation.cancel());
    const previousOverflow = element.style.overflow;
    if (shouldAnimateHeight) {
      element.style.overflow = "hidden";
    }
    const animation = element.animate(
      [
        {
          height: shouldAnimateHeight ? `${previousRect.height}px` : undefined,
          transform: `translate(${deltaX}px, ${deltaY}px)`,
        },
        {
          height: shouldAnimateHeight ? `${nextRect.height}px` : undefined,
          transform: "translate(0, 0)",
        },
      ],
      {
        duration: 150,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      },
    );
    animation.addEventListener(
      "finish",
      () => {
        element.style.overflow = previousOverflow;
      },
      { once: true },
    );
    animation.addEventListener(
      "cancel",
      () => {
        element.style.overflow = previousOverflow;
      },
      { once: true },
    );
  });
}

export function WorkspaceGroupedTasksSection({
  workspaceTabs,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  activeTaskId,
  onSelectTask,
  onCreateTask,
  onOpenFileTree,
  onCreateGroupActionChange,
  onCreateDraftTaskActionChange,
  collapsedGroupIds,
  onGroupedTaskGroupIdsChange,
  onCollapsedGroupIdsChange,
  onStickyGroupHeaderChange,
  onOpenAutomations,
}: {
  workspaceTabs: WorkspaceTabState[];
  activeWorkspacePath: string;
  activeWorkspaceIdentity?: string;
  activeTaskId: string | null;
  onSelectTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  onCreateTask: (request?: CreateTaskRequest) => void;
  onOpenFileTree?: (target: {
    workspacePath: string;
    workspaceName: string;
    workspaceIdentity?: string;
    workspaceRemoteSessionId?: string;
  }) => void;
  onCreateGroupActionChange?: (action: (() => void) | null) => void;
  onCreateDraftTaskActionChange?: (action: (() => void) | null) => void;
  collapsedGroupIds: ReadonlySet<string>;
  onGroupedTaskGroupIdsChange?: (groupIds: string[]) => void;
  onCollapsedGroupIdsChange: (updater: (currentGroupIds: Set<string>) => Set<string>) => void;
  onStickyGroupHeaderChange?: (node: ReactNode | null) => void;
  /** The time system is divided.”+"/The right key to the new route Automations The main view. */
  onOpenAutomations?: () => void;
}) {
  const { intl } = useOrvletIntl();
  const baseServices = useBaseWorkspaceServices();
  const sessionsById = useRemoteWorkspaceSessionStore((state) => state.sessionsById);
  const sessionIdByWorkspaceIdentity = useRemoteWorkspaceSessionStore(
    (state) => state.sessionIdByWorkspaceIdentity,
  );
  const sessionIdByWorkspacePath = useRemoteWorkspaceSessionStore(
    (state) => state.sessionIdByWorkspacePath,
  );
  const serviceResolverState = useMemo(
    () => ({
      sessionsById,
      sessionIdByWorkspaceIdentity,
      sessionIdByWorkspacePath,
    }),
    [sessionIdByWorkspaceIdentity, sessionIdByWorkspacePath, sessionsById],
  );
  const workspaceServiceLookup = useMemo(
    () => buildWorkspaceServiceLookup(workspaceTabs, baseServices, serviceResolverState),
    [baseServices, serviceResolverState, workspaceTabs],
  );
  const removeTaskState = useOrvletSessionStore((state) => state.removeTaskState);
  const upsertOptimisticTaskListItem = useOrvletSessionStore(
    (state) => state.upsertOptimisticTaskListItem,
  );
  const setTaskUnreadIndicator = useOrvletSessionStore((state) => state.setTaskUnreadIndicator);
  const groupedDraftTask = useOrvletSessionStore(
    (state) =>
      selectWorkspaceOrvletState(state, activeWorkspacePath, activeWorkspaceIdentity)
        .groupedDraftTask,
  );
  const groupedDraftFocusVersion = useOrvletSessionStore(
    (state) =>
      selectWorkspaceOrvletState(state, activeWorkspacePath, activeWorkspaceIdentity)
        .draftFocusVersion,
  );
  const clearGroupedDraftTask = useOrvletSessionStore((state) => state.clearGroupedDraftTask);
  const {
    view: authoritativeView,
    setView,
    loading,
    initialized,
    saving,
    createGroup,
    renameGroup,
    updateGroupColor,
    ungroupGroup,
    applyOrder,
  } = useGroupedTaskView({
    workspaceTabs,
  });
  const [archivingTaskKeys, setArchivingTaskKeys] = useState<ReadonlySet<string>>(() => new Set());
  // Spaces (specs/sidebar-organization.md): the active Space shows its own collections and the loose tasks of its projects.
  const spaces = useSidebarSpacesStore((state) => state.spaces);
  const activeSpaceId = useSidebarSpacesStore((state) => state.activeSpaceId);
  const activeSpace = useMemo(() => findActiveSpace({ spaces, activeSpaceId }), [spaces, activeSpaceId]);
  const view = useMemo(
    () => filterGroupedViewBySpace(filterGroupedViewByTaskKeys(authoritativeView, archivingTaskKeys), activeSpace),
    [activeSpace, archivingTaskKeys, authoritativeView],
  );

  useEffect(() => {
    if (archivingTaskKeys.size === 0) {
      return;
    }
    setArchivingTaskKeys((current) => {
      const next = new Set(
        [...current].filter((key) => findTaskInGroupedView(authoritativeView, key)),
      );
      return next.size === current.size ? current : next;
    });
  }, [archivingTaskKeys.size, authoritativeView]);
  const groupedSectionRootRef = useRef<HTMLDivElement | null>(null);
  // have painted grouped List: After any loading/The uninitialized cranes will no longer return to the empty door prohibition.
  // When charging if the module-level cache has been extinguished view,
  // the plant will draw a list, the lock directly plant true — “rendering
  // time”
  // The window is shortened to only the real front screen remains.
  const hasPaintedGroupedListRef = useRef(view.nodes.length > 0);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const groupMenuItemsRef = useRef<TaskGroupMenuItem[]>([]);
  const groupIdsRef = useRef<string[]>([]);
  const dragOriginViewRef = useRef<OrvletGroupedTaskView | null>(null);
  const dragPreviewViewRef = useRef<OrvletGroupedTaskView | null>(null);
  const lastDragOverEventRef = useRef<DragOverEvent | null>(null);
  const createDraftContextRef = useRef({
    activeTaskId,
    activeWorkspaceIdentity,
    activeWorkspacePath,
    groupedDraftPlacement: groupedDraftTask?.placement,
    view,
  });
  const groupDragCollapsedSnapshotRef = useRef<Set<string> | null>(null);
  const layoutAnimationFrameRef = useRef<number | null>(null);
  const dragDirectionRef = useRef<GroupedTaskDragDirectionPosition>("after");
  const lastDragDeltaYRef = useRef(0);
  const workbenchDragPayloadRef = useRef<WorkbenchSessionDragPayload | null>(null);
  const workbenchPointerPositionTrackerRef = useRef<WorkbenchPointerPositionTracker | null>(null);
  const [renamingTaskKey, setRenamingTaskKey] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [newGroupSetupId, setNewGroupSetupId] = useState<string | null>(null);
  const [activeDragTaskKey, setActiveDragTaskKey] = useState<string | null>(null);
  const [activeDragGroupId, setActiveDragGroupId] = useState<string | null>(null);
  const [activeDragOverlayWidth, setActiveDragOverlayWidth] = useState<number | null>(null);
  const [stickyGroupId, setStickyGroupId] = useState<string | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 6,
      },
    }),
  );
  const isGroupedDraftActive = Boolean(groupedDraftTask && activeTaskId === null);
  const handleGroupedPointerDownCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      // must be in dnd-kit Activate before listening, to catch over 6px The first value
      // pointermove; Fast to get Workbench And then you must use the real viewport The coordinates.
      workbenchPointerPositionTrackerRef.current?.dispose();
      workbenchPointerPositionTrackerRef.current = createWorkbenchPointerPositionTracker(
        event.currentTarget.ownerDocument,
        event.nativeEvent,
      );
    },
    [],
  );
  useEffect(
    () => () => {
      workbenchPointerPositionTrackerRef.current?.dispose();
      workbenchPointerPositionTrackerRef.current = null;
      cancelWorkbenchPointerDrag();
    },
    [],
  );
  useEffect(() => {
    createDraftContextRef.current = {
      activeTaskId,
      activeWorkspaceIdentity,
      activeWorkspacePath,
      groupedDraftPlacement: groupedDraftTask?.placement,
      view,
    };
  }, [
    activeTaskId,
    activeWorkspaceIdentity,
    activeWorkspacePath,
    groupedDraftTask?.placement,
    view,
  ]);
  const handleCreateTopDraftTask = useCallback(() => {
    onCreateTask({ groupedDraftPlacement: { type: "top" } });
  }, [onCreateTask]);
  const handleCreateGroupDraftTask = useCallback(
    (groupId: string) => {
      onCollapsedGroupIdsChange((current) => {
        if (!current.has(groupId)) {
          return current;
        }
        const next = new Set(current);
        next.delete(groupId);
        return next;
      });
      onCreateTask({ groupedDraftPlacement: { type: "group", groupId } });
    },
    [onCollapsedGroupIdsChange, onCreateTask],
  );
  const projectPrefsApi = useProjectPrefs();
  const projectChoices = useMemo<NewTaskProjectChoice[]>(() => {
    const activeKey = buildTaskWorkspaceKey(activeWorkspacePath, activeWorkspaceIdentity);
    const noProjectLabel = intl.formatMessage({ id: "workspaceSidebar.conversationsSection" });
    const choices = workspaceTabs.map((tab) => {
      const key = buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity);
      const noProject = tab.workspacePurpose === "conversation";
      return {
        key,
        label: noProject
          ? noProjectLabel
          : tab.label || getPathLeaf(tab.workspacePath) || tab.workspacePath,
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        noProject,
        current: key === activeKey,
        disabled: isWorkspaceReadOnly({ tabs: workspaceTabs }, tab.workspacePath, tab.workspaceIdentity),
      };
    });
    // Folders first (pinned projects lead, archived ones are left out), then No project.
    const folders = orderProjects(
      choices.filter((choice) => !choice.noProject),
      (choice) => choice.workspaceIdentity?.trim() || choice.workspacePath,
      projectPrefsApi.prefs,
    );
    return [...folders, ...choices.filter((choice) => choice.noProject)];
  }, [activeWorkspaceIdentity, activeWorkspacePath, intl, projectPrefsApi.prefs, workspaceTabs]);
  const handleCreateGroupTaskInProject = useCallback(
    (groupId: string, choice: NewTaskProjectChoice) => {
      onCollapsedGroupIdsChange((current) => {
        if (!current.has(groupId)) {
          return current;
        }
        const next = new Set(current);
        next.delete(groupId);
        return next;
      });
      onCreateTask({
        groupedDraftPlacement: { type: "group", groupId },
        targetWorkspace: {
          workspacePath: choice.workspacePath,
          ...(choice.workspaceIdentity ? { workspaceIdentity: choice.workspaceIdentity } : {}),
        },
      });
    },
    [onCollapsedGroupIdsChange, onCreateTask],
  );
  const handleCreateContextualDraftTask = useCallback(() => {
    const {
      activeTaskId: currentActiveTaskId,
      activeWorkspaceIdentity: currentActiveWorkspaceIdentity,
      activeWorkspacePath: currentActiveWorkspacePath,
      groupedDraftPlacement,
      view: currentView,
    } = createDraftContextRef.current;
    const activeTaskKey = currentActiveTaskId
      ? taskKey({
          taskId: currentActiveTaskId,
          workspaceIdentity: currentActiveWorkspaceIdentity,
          workspacePath: currentActiveWorkspacePath,
        })
      : null;
    const draftPlacement = activeTaskKey
      ? resolveGroupedDraftTaskPlacementForTask(currentView, activeTaskKey)
      : (groupedDraftPlacement ?? { type: "top" });
    if (draftPlacement.type === "group") {
      onCollapsedGroupIdsChange((current) => {
        if (!current.has(draftPlacement.groupId)) {
          return current;
        }
        const next = new Set(current);
        next.delete(draftPlacement.groupId);
        return next;
      });
    }
    onCreateTask({ groupedDraftPlacement: draftPlacement });
  }, [onCollapsedGroupIdsChange, onCreateTask]);
  const handleCloseGroupedDraftTask = useCallback(() => {
    // grouped The draft will be cut workspace Time to move to the target workspace.
    // Only by users is closed, real task Cleaning when creating or clearly leaving the draft, cannot follow the list component removal automatically.
    clearGroupedDraftTask(activeWorkspacePath, activeWorkspaceIdentity);
  }, [activeWorkspaceIdentity, activeWorkspacePath, clearGroupedDraftTask]);
  useEffect(() => {
    onCreateDraftTaskActionChange?.(handleCreateContextualDraftTask);
    return () => onCreateDraftTaskActionChange?.(null);
  }, [handleCreateContextualDraftTask, onCreateDraftTaskActionChange]);
  useEffect(() => {
    if (groupedDraftTask?.placement.type !== "top") {
      return;
    }
    const rootElement = groupedSectionRootRef.current;
    if (!rootElement) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      const scrollContainer = findNearestScrollableAncestor(rootElement);
      // The whole New task The draft was created in grouped Top of the list.
      // Users may have gone down group; Here, the list rolls the line to zero in the input word meaning, not only to ensure the draft is visible.
      scrollContainer?.scrollTo({ top: 0 });
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [groupedDraftFocusVersion, groupedDraftTask]);
  const groups = useMemo<TaskGroupMenuItem[]>(() => {
    const nextGroups = view.nodes.flatMap((node) =>
      node.type === "group"
        ? [
            {
              id: node.group.id,
              title: node.group.title,
              color: node.group.color,
            },
          ]
        : [],
    );
    if (areTaskGroupMenuItemsEqual(groupMenuItemsRef.current, nextGroups)) {
      return groupMenuItemsRef.current;
    }
    groupMenuItemsRef.current = nextGroups;
    return nextGroups;
  }, [view.nodes]);
  // Nested collections (specs/nested-collections.md): children are shown right after their parent, indented.
  const parentIdByCollectionId = useTaskCollectionStore((state) => state.parentIdByCollectionId);
  const nestedRows = useMemo(() => nestCollectionNodes(view.nodes, parentIdByCollectionId), [parentIdByCollectionId, view.nodes]);
  const displayNodes = useMemo(() => nestedRows.map((row) => row.node), [nestedRows]);
  const nestedDepthByGroupId = useMemo(
    () => new Map(nestedRows.flatMap((row) => (row.node.type === "group" ? [[row.node.group.id, row.depth] as const] : []))),
    [nestedRows],
  );
  const nestTargetsFor = useCallback(
    (groupId: string): TaskGroupMenuItem[] => {
      if (Object.values(parentIdByCollectionId).includes(groupId)) return [];
      return groups.filter(
        (candidate) =>
          candidate.id !== groupId &&
          candidate.id !== CRON_DEFAULT_GROUP_ID &&
          parentIdByCollectionId[candidate.id] === undefined &&
          candidate.id !== parentIdByCollectionId[groupId],
      );
    },
    [groups, parentIdByCollectionId],
  );
  const handleMoveGroupIntoCollection = useCallback(
    (groupId: string, parentGroupId: string | null) => {
      void baseServices.orvletTaskService
        .setTaskGroupParent({ groupId, parentGroupId })
        .then(() => bumpTaskListMembershipVersion())
        .catch((error: unknown) => {
          toast(error instanceof Error && error.message ? error.message : intl.formatMessage({ id: "taskGroup.moveIntoFailed" }));
        });
    },
    [baseServices.orvletTaskService, intl],
  );
  const groupIds = useMemo(() => {
    const nextGroupIds = getGroupedTaskGroupIds(view);
    if (areStringArraysEqual(groupIdsRef.current, nextGroupIds)) {
      return groupIdsRef.current;
    }
    groupIdsRef.current = nextGroupIds;
    return nextGroupIds;
  }, [view]);
  useEffect(() => {
    onGroupedTaskGroupIdsChange?.(groupIds);
  }, [groupIds, onGroupedTaskGroupIdsChange]);
  useEffect(() => {
    const rootElement = groupedSectionRootRef.current;
    if (!rootElement || activeDragTaskKey !== null || activeDragGroupId !== null) {
      setStickyGroupId(null);
      return undefined;
    }
    const scrollContainer = findNearestScrollableAncestor(rootElement);
    if (!scrollContainer) {
      setStickyGroupId(null);
      return undefined;
    }
    let animationFrame: number | null = null;
    const updateStickyGroup = () => {
      animationFrame = null;
      setStickyGroupId(resolveStickyGroupedTaskGroupId(rootElement));
    };
    const scheduleUpdate = () => {
      if (animationFrame !== null) {
        return;
      }
      animationFrame = window.requestAnimationFrame(updateStickyGroup);
    };
    updateStickyGroup();
    scrollContainer.addEventListener("scroll", scheduleUpdate, {
      passive: true,
    });
    window.addEventListener("resize", scheduleUpdate);
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleUpdate);
    resizeObserver?.observe(rootElement);
    return () => {
      if (animationFrame !== null) {
        window.cancelAnimationFrame(animationFrame);
      }
      scrollContainer.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      resizeObserver?.disconnect();
    };
  }, [
    activeDragGroupId,
    activeDragTaskKey,
    collapsedGroupIds,
    groupedDraftTask?.placement,
    view.nodes,
  ]);
  const workspaceTabByKey = useMemo(
    () =>
      new Map(
        workspaceTabs.map((tab) => [
          buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity),
          tab,
        ]),
      ),
    [workspaceTabs],
  );

  const getTaskWorkspaceLabel = useCallback(
    (task: OrvletTaskMeta) => {
      const tab = workspaceTabByKey.get(
        buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
      );
      if (tab?.workspacePurpose === "conversation") {
        return intl.formatMessage({
          id: "workspaceSidebar.conversationsSection",
        });
      }
      return tab?.label || getPathLeaf(task.workspacePath) || task.workspacePath;
    },
    [intl, workspaceTabByKey],
  );
  const draftWorkspaceLabel = useMemo(() => {
    const tab = workspaceTabByKey.get(
      buildTaskWorkspaceKey(activeWorkspacePath, activeWorkspaceIdentity),
    );
    if (tab?.workspacePurpose === "conversation") {
      return intl.formatMessage({
        id: "workspaceSidebar.conversationsSection",
      });
    }
    return tab?.label || getPathLeaf(activeWorkspacePath) || activeWorkspacePath;
  }, [activeWorkspaceIdentity, activeWorkspacePath, intl, workspaceTabByKey]);

  const getTaskRemoteSessionId = useCallback(
    (task: OrvletTaskMeta) =>
      workspaceServiceLookup.get(buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity))
        ?.remoteSessionId,
    [workspaceServiceLookup],
  );

  const handleOpenTaskFileTree = useCallback(
    (task: OrvletTaskMeta) => {
      const target = resolveTaskFileTreeTargetFromTabs(task, workspaceTabs);
      if (!onOpenFileTree || !target) {
        return;
      }
      onOpenFileTree(target);
    },
    [onOpenFileTree, workspaceTabs],
  );

  const handleCreateGroup = useCallback(() => {
    void createGroup()
      .then((group) => {
        setNewGroupSetupId(group.id);
      })
      .catch(() => {
        toast(intl.formatMessage({ id: "taskGroup.createFailed" }));
      });
  }, [createGroup, intl]);

  useEffect(() => {
    onCreateGroupActionChange?.(handleCreateGroup);
    return () => onCreateGroupActionChange?.(null);
  }, [handleCreateGroup, onCreateGroupActionChange]);

  const handleNewGroupSetupStarted = useCallback((groupId: string) => {
    setNewGroupSetupId((currentGroupId) => (currentGroupId === groupId ? null : currentGroupId));
  }, []);

  const handleToggleGroupCollapsed = useCallback(
    (groupId: string) => {
      onCollapsedGroupIdsChange((currentGroupIds) => {
        const nextGroupIds = new Set(currentGroupIds);
        if (nextGroupIds.has(groupId)) {
          nextGroupIds.delete(groupId);
        } else {
          nextGroupIds.add(groupId);
        }
        return nextGroupIds;
      });
    },
    [onCollapsedGroupIdsChange],
  );
  const isGroupCollapsed = useCallback(
    (groupId: string) => collapsedGroupIds.has(groupId),
    [collapsedGroupIds],
  );

  const handleCancelRenameTask = useCallback(() => {
    setRenamingTaskKey(null);
    setRenameDraft("");
  }, []);

  const handleStartRenameTask = useCallback((task: OrvletTaskMeta) => {
    setRenamingTaskKey(taskKey(task));
    setRenameDraft(task.title ?? "");
  }, []);

  const handleMoveTaskToGroup = useCallback(
    (task: OrvletTaskMeta, groupId: string | null) => {
      // archivingTaskKeys After filtering view Only for rendering; if you calculate and persistence sort it,
      // Any structural changes before the archive request fails will permanently remove hidden tasks from the authority group.
      const nextView = moveTaskByMenu(authoritativeView, task, groupId);
      if (nextView === authoritativeView) {
        return;
      }
      void applyOrder(nextView).catch(() => {
        toast(intl.formatMessage({ id: "taskGroup.updateFailed" }));
      });
    },
    [applyOrder, authoritativeView, intl],
  );

  const handleMoveTaskToTop = useCallback(
    (task: OrvletTaskMeta) => {
      const nextView = moveTaskToTopByMenu(authoritativeView, task);
      if (nextView === authoritativeView) {
        return;
      }
      void applyOrder(nextView).catch(() => {
        toast(intl.formatMessage({ id: "taskGroup.updateFailed" }));
      });
    },
    [applyOrder, authoritativeView, intl],
  );

  const handleSubmitRenameTask = useCallback(async () => {
    if (!renamingTaskKey) {
      return;
    }

    const task = findTaskInGroupedView(view, renamingTaskKey);
    if (!task) {
      handleCancelRenameTask();
      return;
    }
    const workspaceServices = workspaceServiceLookup.get(
      buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
    );
    if (!workspaceServices) {
      handleCancelRenameTask();
      return;
    }

    const normalizedTitle = renameDraft.trim();
    if (normalizedTitle === (task.title ?? "").trim()) {
      handleCancelRenameTask();
      return;
    }

    try {
      const meta = await workspaceServices.services.orvletTaskService.renameTask({
        taskId: task.taskId,
        workspacePath: task.workspacePath,
        title: normalizedTitle,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
      });

      if (!meta) {
        toast(intl.formatMessage({ id: "taskList.renameFailed" }));
        return;
      }

      setView((currentView) => replaceTaskInGroupedView(currentView, meta));
      upsertOptimisticTaskListItem(task.workspacePath, meta, task.workspaceIdentity);
      applyTaskQueryCacheMutation({
        previousTask: task,
        nextTask: meta,
        previousState: { pinned: false, archived: false },
        nextState: { pinned: false, archived: false },
      });
      handleCancelRenameTask();
    } catch {
      toast(intl.formatMessage({ id: "taskList.renameFailed" }));
    }
  }, [
    handleCancelRenameTask,
    intl,
    renameDraft,
    renamingTaskKey,
    setView,
    upsertOptimisticTaskListItem,
    view,
    workspaceServiceLookup,
  ]);

  const handleMarkTaskAsUnread = useCallback(
    (task: OrvletTaskMeta) => {
      const workspaceServices = workspaceServiceLookup.get(
        buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
      );
      if (!workspaceServices) {
        return;
      }

      markTaskUnreadByHand((task.workspaceIdentity ?? "").trim() || task.workspacePath, task.taskId);
      void workspaceServices.services.orvletTaskService
        .setTaskUnread({
          taskId: task.taskId,
          workspacePath: task.workspacePath,
          unread: true,
          ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        })
        .then((meta) => {
          setTaskUnreadIndicator(task.workspacePath, task.taskId, true, task.workspaceIdentity);
          setView((currentView) => replaceTaskInGroupedView(currentView, meta));
          upsertOptimisticTaskListItem(task.workspacePath, meta, task.workspaceIdentity);
          applyTaskQueryCacheMutation({
            previousTask: task,
            nextTask: meta,
            previousState: { pinned: false, archived: false },
            nextState: { pinned: false, archived: false },
          });
        })
        .catch(() => {
          toast(intl.formatMessage({ id: "taskList.markAsUnreadFailed" }));
        });
    },
    [intl, setTaskUnreadIndicator, setView, upsertOptimisticTaskListItem, workspaceServiceLookup],
  );

  const handleCloseTask = useCallback(
    (task: OrvletTaskMeta) => {
      const workspaceServices = workspaceServiceLookup.get(
        buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
      );
      if (!workspaceServices) {
        return;
      }

      const closingTaskKey = taskKey(task);
      setArchivingTaskKeys((current) => {
        if (current.has(closingTaskKey)) {
          return current;
        }
        return new Set(current).add(closingTaskKey);
      });

      void workspaceServices.services.orvletTaskService
        .archiveTask({
          taskId: task.taskId,
          workspacePath: task.workspacePath,
          ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        })
        .then((meta) => {
          // grouped The Background refresh may be carried before the archive membership, Directly cover optimistic removal.
          // Successful change after success membership; The rendering layer continues to block it before the authorized list confirms its disappearance task.
          bumpTaskListMembershipVersion();
          removeTaskState(task.workspacePath, task.taskId, task.workspaceIdentity);
          if (task.workspaceIdentity) {
            useRemoteTimelineTaskStore
              .getState()
              .removeTask(task.workspacePath, task.taskId, task.workspaceIdentity);
            useRemotePinnedTaskStore
              .getState()
              .removeTask(task.workspacePath, task.taskId, task.workspaceIdentity);
          }
          applyTaskQueryCacheMutation({
            previousTask: task,
            nextTask: meta,
            previousState: { pinned: false, archived: false },
            nextState: { pinned: false, archived: true },
          });
        })
        .catch(() => {
          setArchivingTaskKeys((current) => {
            if (!current.has(closingTaskKey)) {
              return current;
            }
            const next = new Set(current);
            next.delete(closingTaskKey);
            return next;
          });
          toast(intl.formatMessage({ id: "taskList.archiveFailed" }));
        });
    },
    [intl, removeTaskState, workspaceServiceLookup],
  );

  const handleRenameGroup = useCallback(
    (groupId: string, title: string) => {
      void renameGroup(groupId, title).catch(() => {
        toast(intl.formatMessage({ id: "taskGroup.renameFailed" }));
      });
    },
    [intl, renameGroup],
  );

  const handleUpdateGroupColor = useCallback(
    (groupId: string, color: OrvletTaskGroupColor) => {
      void updateGroupColor(groupId, color).catch(() => {
        toast(intl.formatMessage({ id: "taskGroup.colorFailed" }));
      });
    },
    [intl, updateGroupColor],
  );

  const handleUngroupGroup = useCallback(
    (groupId: string) => {
      void ungroupGroup(groupId).catch(() => {
        toast(intl.formatMessage({ id: "taskGroup.ungroupFailed" }));
      });
    },
    [intl, ungroupGroup],
  );

  useEffect(() => {
    return () => {
      if (layoutAnimationFrameRef.current !== null) {
        window.cancelAnimationFrame(layoutAnimationFrameRef.current);
      }
    };
  }, []);

  const setViewWithGroupedTaskAnimation = useCallback(
    (nextView: OrvletGroupedTaskView) => {
      const previousRects = collectGroupedTaskLayoutRects(groupedSectionRootRef.current);
      setView(nextView);
      if (layoutAnimationFrameRef.current !== null) {
        window.cancelAnimationFrame(layoutAnimationFrameRef.current);
      }
      layoutAnimationFrameRef.current = window.requestAnimationFrame(() => {
        layoutAnimationFrameRef.current = null;
        animateGroupedTaskLayoutFrom(groupedSectionRootRef.current, previousRects);
      });
    },
    [setView],
  );

  useEffect(() => {
    if (!renamingTaskKey) {
      return;
    }
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renamingTaskKey]);

  useEffect(() => {
    if (!renamingTaskKey) {
      return;
    }
    if (!findTaskInGroupedView(view, renamingTaskKey)) {
      handleCancelRenameTask();
    }
  }, [handleCancelRenameTask, renamingTaskKey, view]);

  const restoreGroupDragCollapsedState = useCallback(() => {
    const snapshot = groupDragCollapsedSnapshotRef.current;
    if (!snapshot) {
      return;
    }
    groupDragCollapsedSnapshotRef.current = null;
    onCollapsedGroupIdsChange(() => new Set(snapshot));
  }, [onCollapsedGroupIdsChange]);

  const handleGroupedTaskDragStart = useCallback(
    (event: DragStartEvent) => {
      dragDirectionRef.current = "after";
      lastDragDeltaYRef.current = 0;
      lastDragOverEventRef.current = null;
      const nextActiveGroupId = getGroupedTaskDragGroupId(event.active.data.current);
      if (nextActiveGroupId) {
        dragOriginViewRef.current = authoritativeView;
        dragPreviewViewRef.current = authoritativeView;
        groupDragCollapsedSnapshotRef.current = new Set(collapsedGroupIds);
        setActiveDragGroupId(nextActiveGroupId);
        const nextWidth = measureGroupedGroupPreviewWidth(
          groupedSectionRootRef.current,
          nextActiveGroupId,
        );
        if (nextWidth !== null) {
          setActiveDragOverlayWidth(nextWidth);
        }
        onCollapsedGroupIdsChange((currentGroupIds) => {
          if (currentGroupIds.has(nextActiveGroupId)) {
            return currentGroupIds;
          }
          const nextGroupIds = new Set(currentGroupIds);
          nextGroupIds.add(nextActiveGroupId);
          return nextGroupIds;
        });
        return;
      }
      const nextActiveTaskKey = getGroupedTaskDragTaskKey(event.active.data.current);
      if (!nextActiveTaskKey) {
        return;
      }
      const activeTask = findTaskInGroupedView(view, nextActiveTaskKey);
      if (activeTask) {
        workbenchDragPayloadRef.current = {
          kind: "orvlet/session",
          workspacePath: activeTask.workspacePath,
          workspaceIdentity: activeTask.workspaceIdentity,
          remoteSessionId: getTaskRemoteSessionId(activeTask),
          sessionId: activeTask.taskId,
        };
      }
      dragOriginViewRef.current = authoritativeView;
      dragPreviewViewRef.current = authoritativeView;
      // task overlay The width is only drag start Tested once.
      // Depending on before view of layout effect They will pull every time preview Synchronization after reset setState, Easy and dnd-kit Measurement forms a embedded upgrade cycle.
      const nextWidth = measureGroupedTaskPreviewWidth(
        groupedSectionRootRef.current,
        nextActiveTaskKey,
      );
      if (nextWidth !== null) {
        setActiveDragOverlayWidth(nextWidth);
      }
      setActiveDragTaskKey(nextActiveTaskKey);
    },
    [collapsedGroupIds, getTaskRemoteSessionId, onCollapsedGroupIdsChange, authoritativeView, view],
  );

  const applyGroupedTaskDragOverPreview = useCallback(
    (event: DragOverEvent) => {
      const activeTaskKey = getGroupedTaskDragTaskKey(event.active.data.current);
      const activeGroupId = getGroupedTaskDragGroupId(event.active.data.current);
      if ((!activeTaskKey && !activeGroupId) || !event.over) {
        return;
      }
      const currentPreviewView = dragPreviewViewRef.current ?? authoritativeView;
      const dragDirection = dragDirectionRef.current;
      const nextView = activeGroupId
        ? getGroupedGroupOverTaskPreviewView(
            getGroupedGroupOverGroupPreviewView(currentPreviewView, event, dragDirection),
            event,
            dragDirection,
          )
        : getGroupedTaskOverTaskPreviewView(
            getGroupedTaskOverEmptyDropZonePreviewView(
              getGroupedTaskOverGroupFooterPreviewView(
                getGroupedTaskOverGroupHeaderPreviewView(
                  getGroupedTaskOverCollapsedGroupPreviewView(
                    currentPreviewView,
                    event,
                    dragDirection,
                  ),
                  event,
                  dragDirection,
                ),
                event,
                dragDirection,
              ),
              event,
            ),
            event,
            dragDirection,
          );
      if (
        nextView === currentPreviewView ||
        getGroupedTaskViewSignature(nextView) === getGroupedTaskViewSignature(currentPreviewView)
      ) {
        return;
      }
      dragPreviewViewRef.current = nextView;
      setViewWithGroupedTaskAnimation(nextView);
    },
    [authoritativeView, setViewWithGroupedTaskAnimation],
  );

  const handleGroupedTaskDragMove = useCallback(
    (event: DragMoveEvent) => {
      const workbenchPayload = workbenchDragPayloadRef.current;
      const position = workbenchPointerPositionTrackerRef.current?.getPosition();
      if (workbenchPayload && position) {
        updateWorkbenchPointerDrag(workbenchPayload, position.x, position.y);
      }
      const nextDeltaY = event.delta.y;
      const previousDirection = dragDirectionRef.current;
      if (nextDeltaY > lastDragDeltaYRef.current) {
        dragDirectionRef.current = "after";
      } else if (nextDeltaY < lastDragDeltaYRef.current) {
        dragDirectionRef.current = "before";
      }
      lastDragDeltaYRef.current = nextDeltaY;
      if (dragDirectionRef.current !== previousDirection && lastDragOverEventRef.current) {
        applyGroupedTaskDragOverPreview(lastDragOverEventRef.current);
      }
    },
    [applyGroupedTaskDragOverPreview],
  );

  const handleGroupedTaskDragOver = useCallback(
    (event: DragOverEvent) => {
      lastDragOverEventRef.current = event.over ? event : null;
      applyGroupedTaskDragOverPreview(event);
    },
    [applyGroupedTaskDragOverPreview],
  );

  const resetGroupedTaskDrag = useCallback(() => {
    cancelWorkbenchPointerDrag();
    workbenchDragPayloadRef.current = null;
    workbenchPointerPositionTrackerRef.current?.dispose();
    workbenchPointerPositionTrackerRef.current = null;
    setActiveDragTaskKey(null);
    setActiveDragGroupId(null);
    setActiveDragOverlayWidth(null);
    dragDirectionRef.current = "after";
    lastDragDeltaYRef.current = 0;
    lastDragOverEventRef.current = null;
    dragOriginViewRef.current = null;
    dragPreviewViewRef.current = null;
  }, []);

  const handleGroupedTaskDragCancel = useCallback(
    (event?: DragCancelEvent) => {
      const activeGroupId =
        getGroupedTaskDragGroupId(event?.active.data.current) ?? activeDragGroupId;
      if (activeGroupId) {
        restoreGroupDragCollapsedState();
        resetGroupedTaskDrag();
        return;
      }
      if (dragOriginViewRef.current) {
        setViewWithGroupedTaskAnimation(dragOriginViewRef.current);
      }
      resetGroupedTaskDrag();
    },
    [
      activeDragGroupId,
      resetGroupedTaskDrag,
      restoreGroupDragCollapsedState,
      setViewWithGroupedTaskAnimation,
    ],
  );

  const handleGroupedTaskDragEnd = useCallback(
    (event: DragEndEvent) => {
      const activeGroupId =
        getGroupedTaskDragGroupId(event.active.data.current) ?? activeDragGroupId;
      if (activeGroupId) {
        const originView = dragOriginViewRef.current;
        const currentPreviewView = dragPreviewViewRef.current ?? authoritativeView;
        const nextView = currentPreviewView;
        restoreGroupDragCollapsedState();
        resetGroupedTaskDrag();
        if (
          !originView ||
          getGroupedTaskViewSignature(nextView) === getGroupedTaskViewSignature(originView)
        ) {
          if (originView) {
            setViewWithGroupedTaskAnimation(originView);
          }
          return;
        }
        setViewWithGroupedTaskAnimation(nextView);
        void applyOrder(nextView).catch(() => {
          setViewWithGroupedTaskAnimation(originView);
          toast(intl.formatMessage({ id: "taskGroup.updateFailed" }));
        });
        return;
      }
      const originView = dragOriginViewRef.current;
      const workbenchPayload = workbenchDragPayloadRef.current;
      const workbenchDropPosition =
        workbenchPointerPositionTrackerRef.current?.getPosition() ?? null;
      if (
        originView &&
        workbenchPayload &&
        workbenchDropPosition &&
        finishWorkbenchPointerDrag(
          workbenchPayload,
          workbenchDropPosition.x,
          workbenchDropPosition.y,
        )
      ) {
        resetGroupedTaskDrag();
        setViewWithGroupedTaskAnimation(originView);
        return;
      }
      const currentPreviewView = dragPreviewViewRef.current ?? authoritativeView;
      const nextView = currentPreviewView;
      resetGroupedTaskDrag();
      if (
        !originView ||
        getGroupedTaskViewSignature(nextView) === getGroupedTaskViewSignature(originView)
      ) {
        if (originView) {
          setViewWithGroupedTaskAnimation(originView);
        }
        return;
      }
      setViewWithGroupedTaskAnimation(nextView);
      void applyOrder(nextView).catch(() => {
        setViewWithGroupedTaskAnimation(originView);
        toast(intl.formatMessage({ id: "taskGroup.updateFailed" }));
      });
    },
    [
      activeDragGroupId,
      applyOrder,
      authoritativeView,
      intl,
      resetGroupedTaskDrag,
      restoreGroupDragCollapsedState,
      setViewWithGroupedTaskAnimation,
    ],
  );

  const activeDragTask = useMemo(
    () => (activeDragTaskKey ? findTaskInGroupedView(view, activeDragTaskKey) : null),
    [activeDragTaskKey, view],
  );
  const activeDragGroup = useMemo(
    () =>
      activeDragGroupId
        ? view.nodes.find((node) => node.type === "group" && node.group.id === activeDragGroupId)
        : null,
    [activeDragGroupId, view.nodes],
  );

  useEffect(() => {
    const dragging = activeDragTaskKey !== null || activeDragGroupId !== null;
    if (!dragging || typeof document === "undefined") {
      return undefined;
    }
    const previousCursor = document.body.style.cursor;
    document.body.style.cursor = "grabbing";
    return () => {
      document.body.style.cursor = previousCursor;
    };
  }, [activeDragTaskKey, activeDragGroupId]);

  const groupedTooltipsDisabled = activeDragTaskKey !== null || activeDragGroupId !== null;
  const stickyGroupNode = useMemo(
    () =>
      stickyGroupId
        ? view.nodes.find((node) => node.type === "group" && node.group.id === stickyGroupId)
        : null,
    [view.nodes, stickyGroupId],
  );
  useEffect(() => {
    if (!onStickyGroupHeaderChange) {
      return undefined;
    }
    if (stickyGroupNode?.type !== "group") {
      onStickyGroupHeaderChange(null);
      return () => onStickyGroupHeaderChange(null);
    }
    onStickyGroupHeaderChange(
      <StickyGroupHeader
        node={stickyGroupNode}
        collapsed={collapsedGroupIds.has(stickyGroupNode.group.id)}
        tooltipsDisabled={groupedTooltipsDisabled}
        onCreateTask={() =>
          stickyGroupNode.group.id === CRON_DEFAULT_GROUP_ID
            ? onOpenAutomations?.()
            : handleCreateGroupDraftTask(stickyGroupNode.group.id)
        }
        onToggleCollapsed={handleToggleGroupCollapsed}
        onUpdateGroupColor={handleUpdateGroupColor}
        onUngroupGroup={handleUngroupGroup}
        projectChoices={projectChoices}
        onCreateTaskInProject={handleCreateGroupTaskInProject}
      />,
    );
    return () => onStickyGroupHeaderChange(null);
  }, [
    collapsedGroupIds,
    groupedTooltipsDisabled,
    handleCreateGroupDraftTask,
    onOpenAutomations,
    handleToggleGroupCollapsed,
    handleUngroupGroup,
    handleUpdateGroupColor,
    onStickyGroupHeaderChange,
    projectChoices,
    handleCreateGroupTaskInProject,
    stickyGroupNode,
  ]);

  const renderTopLevelNode = useCallback(
    (node: OrvletGroupedTaskView["nodes"][number]) =>
      node.type === "group" ? (
        <div
          key={node.group.id}
          data-grouped-layout-key={`group:${node.group.id}`}
          data-collection-depth={nestedDepthByGroupId.get(node.group.id) ?? 0}
          className={nestedDepthByGroupId.get(node.group.id) ? "ml-3 border-l border-border-subtle pl-1" : undefined}
        >
          <GroupItem
            node={node}
            groups={groups}
            nestTargets={nestTargetsFor(node.group.id)}
            parentGroup={groups.find((candidate) => candidate.id === parentIdByCollectionId[node.group.id])}
            onMoveGroupIntoCollection={handleMoveGroupIntoCollection}
            activeWorkspacePath={activeWorkspacePath}
            activeWorkspaceIdentity={activeWorkspaceIdentity}
            activeTaskId={activeTaskId}
            getTaskRemoteSessionId={getTaskRemoteSessionId}
            getTaskWorkspaceLabel={getTaskWorkspaceLabel}
            onSelectTask={onSelectTask}
            onCloseTask={handleCloseTask}
            onOpenFileTree={onOpenFileTree ? handleOpenTaskFileTree : undefined}
            onCreateTask={() =>
              node.group.id === CRON_DEFAULT_GROUP_ID
                ? onOpenAutomations?.()
                : handleCreateGroupDraftTask(node.group.id)
            }
            hasDraftTask={
              groupedDraftTask?.placement.type === "group" &&
              groupedDraftTask.placement.groupId === node.group.id
            }
            draftTaskActive={isGroupedDraftActive}
            draftWorkspaceLabel={draftWorkspaceLabel}
            onSelectDraftTask={() => handleCreateGroupDraftTask(node.group.id)}
            onCloseDraftTask={handleCloseGroupedDraftTask}
            onRenameGroup={handleRenameGroup}
            onUpdateGroupColor={handleUpdateGroupColor}
            onUngroupGroup={handleUngroupGroup}
            onMoveTaskToGroup={handleMoveTaskToGroup}
            onMoveTaskToTop={handleMoveTaskToTop}
            onStartRenameTask={handleStartRenameTask}
            onArchiveTask={handleCloseTask}
            onMarkTaskAsUnread={handleMarkTaskAsUnread}
            newGroupSetup={newGroupSetupId === node.group.id}
            onNewGroupSetupStarted={handleNewGroupSetupStarted}
            collapsed={collapsedGroupIds.has(node.group.id)}
            onToggleCollapsed={handleToggleGroupCollapsed}
            activeDragTaskKey={activeDragTaskKey}
            activeDragGroupId={activeDragGroupId}
            tooltipsDisabled={groupedTooltipsDisabled}
            projectChoices={projectChoices}
            onCreateTaskInProject={handleCreateGroupTaskInProject}
          />
        </div>
      ) : (
        <GroupedTaskItem
          key={taskKey(node.task)}
          task={node.task}
          groups={groups}
          remoteSessionId={getTaskRemoteSessionId(node.task)}
          workspaceLabel={getTaskWorkspaceLabel(node.task)}
          activeWorkspacePath={activeWorkspacePath}
          activeWorkspaceIdentity={activeWorkspaceIdentity}
          activeTaskId={activeTaskId}
          onSelectTask={onSelectTask}
          onCloseTask={handleCloseTask}
          onOpenFileTree={onOpenFileTree ? handleOpenTaskFileTree : undefined}
          onMoveTaskToGroup={handleMoveTaskToGroup}
          onMoveTaskToTop={handleMoveTaskToTop}
          onStartRenameTask={handleStartRenameTask}
          onArchiveTask={handleCloseTask}
          onMarkTaskAsUnread={handleMarkTaskAsUnread}
          dragId={taskKey(node.task)}
          dragging={activeDragTaskKey === taskKey(node.task)}
          tooltipsDisabled={groupedTooltipsDisabled}
        />
      ),
    [
      activeTaskId,
      activeWorkspaceIdentity,
      activeWorkspacePath,
      activeDragTaskKey,
      activeDragGroupId,
      groupedTooltipsDisabled,
      collapsedGroupIds,
      draftWorkspaceLabel,
      getTaskRemoteSessionId,
      getTaskWorkspaceLabel,
      groupedDraftTask?.placement,
      groups,
      nestedDepthByGroupId,
      nestTargetsFor,
      parentIdByCollectionId,
      handleMoveGroupIntoCollection,
      handleCloseGroupedDraftTask,
      handleCloseTask,
      handleCreateGroupDraftTask,
      onOpenAutomations,
      handleMoveTaskToGroup,
      handleMoveTaskToTop,
      handleNewGroupSetupStarted,
      handleOpenTaskFileTree,
      handleRenameGroup,
      handleToggleGroupCollapsed,
      handleUngroupGroup,
      handleUpdateGroupColor,
      handleMarkTaskAsUnread,
      handleStartRenameTask,
      isGroupedDraftActive,
      newGroupSetupId,
      onOpenFileTree,
      onSelectTask,
      projectChoices,
      handleCreateGroupTaskInProject,
    ],
  );

  // Only suppress content on the initial load before any nodes have been painted.
  // Once the list has painted, keep rendering existing nodes during subsequent loading states
  // to prevent the entire grouped task tree from flickering or unmounting.
  if (
    shouldHideGroupedTaskContent({
      initialized,
      loading,
      hasNodes: view.nodes.length > 0,
      hasPaintedOnce: hasPaintedGroupedListRef.current,
    })
  ) {
    return null;
  }
  if (view.nodes.length > 0) {
    // Rendering period of writing ref Conditions (forbidden to transfer the photo to non-single state): ref It is a single lock ( false→true, Never to fall back,
    // The new value is only rendered by this view The content suggests. concurrent The rendering that is thrown below will also perform this award, the worst result is
    // The door prohibition is opened in advance, displaying empty documents rather than hiding; the same writing law will produce irreversible leaks in the reversible state.
    hasPaintedGroupedListRef.current = true;
  }
  const dragOverlayWidthStyle = activeDragOverlayWidth
    ? { width: `${activeDragOverlayWidth}px` }
    : undefined;
  const dragOverlayWidthClassName =
    "transition-[width,max-width] duration-150 ease-out motion-reduce:transition-none";

  const groupedTaskDragOverlay = (
    <DragOverlay dropAnimation={GROUPED_TASK_DROP_ANIMATION}>
      {activeDragTask ? (
        <div className={dragOverlayWidthClassName} style={dragOverlayWidthStyle}>
          <GroupedTaskItem
            task={activeDragTask}
            groups={groups}
            remoteSessionId={getTaskRemoteSessionId(activeDragTask)}
            workspaceLabel={getTaskWorkspaceLabel(activeDragTask)}
            activeWorkspacePath={activeWorkspacePath}
            activeWorkspaceIdentity={activeWorkspaceIdentity}
            activeTaskId={activeTaskId}
            onSelectTask={onSelectTask}
            onCloseTask={handleCloseTask}
            onOpenFileTree={onOpenFileTree ? handleOpenTaskFileTree : undefined}
            onMoveTaskToGroup={handleMoveTaskToGroup}
            onMoveTaskToTop={handleMoveTaskToTop}
            onStartRenameTask={handleStartRenameTask}
            onArchiveTask={handleCloseTask}
            onMarkTaskAsUnread={handleMarkTaskAsUnread}
            dragId={activeDragTaskKey ?? undefined}
            dragOverlay
          />
        </div>
      ) : activeDragGroup?.type === "group" ? (
        <GroupDragOverlay
          node={activeDragGroup}
          className={dragOverlayWidthClassName}
          style={dragOverlayWidthStyle}
        />
      ) : null}
    </DragOverlay>
  );

  return (
    <>
      <TaskRenameDialog
        open={renamingTaskKey !== null}
        value={renameDraft}
        inputRef={renameInputRef}
        intl={intl}
        onOpenChange={(open) => {
          if (!open) {
            handleCancelRenameTask();
          }
        }}
        onChange={setRenameDraft}
        onCancel={handleCancelRenameTask}
        onConfirm={() => {
          void handleSubmitRenameTask();
        }}
      />
      <DndContext
        sensors={sensors}
        autoScroll={{ threshold: GROUPED_TASK_AUTO_SCROLL_THRESHOLD }}
        collisionDetection={groupedTaskCollisionDetection}
        onDragStart={handleGroupedTaskDragStart}
        onDragMove={handleGroupedTaskDragMove}
        onDragOver={handleGroupedTaskDragOver}
        onDragEnd={handleGroupedTaskDragEnd}
        onDragCancel={handleGroupedTaskDragCancel}
      >
        <div
          ref={groupedSectionRootRef}
          onPointerDownCapture={handleGroupedPointerDownCapture}
          className={cn("pb-4", saving && "opacity-90")}
        >
          {groupedDraftTask?.placement.type === "top" ? (
            <GroupedDraftTaskRow
              active={isGroupedDraftActive}
              workspaceLabel={draftWorkspaceLabel}
              onSelect={handleCreateTopDraftTask}
              onClose={handleCloseGroupedDraftTask}
            />
          ) : null}
          <VirtualizedGroupedTopLevelList
            nodes={displayNodes}
            isGroupCollapsed={isGroupCollapsed}
            renderNode={renderTopLevelNode}
          />
          {view.nodes.length === 0 && !groupedDraftTask && !loading ? (
            <div className="px-2.5 py-1 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "taskList.noTasks" })}
            </div>
          ) : null}
        </div>
        {/* overlay The mouse is hanging body, Avoid being grouped task Rolling the container/Cut down the impact. */}
        {typeof document === "undefined"
          ? groupedTaskDragOverlay
          : createPortal(groupedTaskDragOverlay, document.body)}
      </DndContext>
    </>
  );
}
