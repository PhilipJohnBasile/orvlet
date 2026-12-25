// Row side of task triage (specs/sidebar-organization.md): ⌘/Ctrl-click and ⇧-click selection,
// ⌘A/Ctrl+A, Space/Shift+Space and Escape on a focused row, and Manual-sort drag reordering inside the row's list.
import { useCallback, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import {
  SIDEBAR_TASK_REORDER_MIME,
  beginTaskReorderDrag,
  endTaskReorderDrag,
  getActiveReorderDragTaskId,
  useIsTaskSelected,
  useTaskTriageScope,
} from "@/sidebar-tasks/TaskTriageScope.js";
import { useSidebarTaskArrangementStore } from "@/sidebar-tasks/taskArrangement.js";
import { useTaskSelectionStore } from "@/sidebar-tasks/taskSelection.js";

export type TaskRowDropPlacement = "before" | "after" | "into" | null;

function isToggleClick(event: { metaKey: boolean; ctrlKey: boolean }): boolean {
  return isAppleKeyboardPlatform() ? event.metaKey : event.ctrlKey;
}

export function useTaskRowTriage(task: OrvletTaskMeta) {
  const scope = useTaskTriageScope();
  const isSelected = useIsTaskSelected(task);
  // Subscribing re-renders memoized rows when the sort mode changes.
  const manualSort = useSidebarTaskArrangementStore((state) => state.sortMode === "manual");
  const treeDrag = scope?.canMoveInTree() ?? false;
  const isReorderable = (manualSort && (scope?.isReorderable() ?? false)) || treeDrag;
  const [dropPlacement, setDropPlacement] = useState<TaskRowDropPlacement>(null);
  const key = buildTaskEntityKey(task);

  /** True when the click was a selection gesture and must not open the task. */
  const handleClick = useCallback(
    (event: MouseEvent) => {
      const store = useTaskSelectionStore.getState();
      if (!scope) return false;
      if (isToggleClick(event) || event.shiftKey) {
        event.preventDefault();
        store.click({ scopeId: scope.scopeId, key, mode: event.shiftKey ? "range" : "toggle" });
        return true;
      }
      store.click({ scopeId: scope.scopeId, key, mode: "plain" });
      return false;
    },
    [key, scope],
  );

  /** True when the key was handled (select all / toggle / clear). */
  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (!scope) return false;
      const store = useTaskSelectionStore.getState();
      if (event.key.toLowerCase() === "a" && isToggleClick(event) && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        store.selectAll();
        return true;
      }
      // Shift+Space toggles this row; with a selection, Space alone toggles so the keyboard can build it.
      if (event.key === " " && !event.altKey && !isToggleClick(event)) {
        if (event.shiftKey || store.selectedKeys.length > 0) {
          event.preventDefault();
          store.click({ scopeId: scope.scopeId, key, mode: "toggle" });
          return true;
        }
      }
      if (event.key === "Escape" && store.selectedKeys.length > 0) {
        event.preventDefault();
        store.clear();
        return true;
      }
      return false;
    },
    [key, scope],
  );

  /** Adds the reorder payload; true when this row may be dragged for reordering. */
  const handleDragStart = useCallback(
    (event: DragEvent) => beginTaskReorderDrag(scope, task.taskId, event.dataTransfer),
    [scope, task.taskId],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const draggedTaskId = getActiveReorderDragTaskId(scope);
      if (!draggedTaskId || draggedTaskId === task.taskId) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const rect = event.currentTarget.getBoundingClientRect();
      const offset = (event.clientY - rect.top) / Math.max(1, rect.height);
      setDropPlacement(treeDrag && offset >= 0.3 && offset <= 0.7 ? "into" : offset < 0.5 ? "before" : "after");
    },
    [scope, task.taskId, treeDrag],
  );

  const handleDragLeave = useCallback(() => setDropPlacement(null), []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const draggedTaskId = getActiveReorderDragTaskId(scope);
      const placement = dropPlacement;
      setDropPlacement(null);
      if (!scope || !draggedTaskId || !placement || draggedTaskId === task.taskId) return;
      if (!event.dataTransfer.types.includes(SIDEBAR_TASK_REORDER_MIME)) return;
      event.preventDefault();
      if (treeDrag) scope.moveInTree(draggedTaskId, task.taskId, placement);
      else if (placement !== "into") scope.reorder(draggedTaskId, task.taskId, placement);
      endTaskReorderDrag();
    },
    [dropPlacement, scope, task.taskId, treeDrag],
  );

  return {
    isSelected,
    isReorderable,
    dropPlacement,
    handleClick,
    handleKeyDown,
    handleDragStart,
    handleDragEnd: endTaskReorderDrag,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  };
}
