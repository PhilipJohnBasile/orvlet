// One task list's triage scope (specs/sidebar-organization.md, "Task triage"): registers the list's
// visible rows for multi-select and, in Manual sort, handles reordering. Rows read it through
// useTaskRowTriage; the context value is stable so streaming updates do not re-render every row.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { moveTaskRelative, useManualTaskOrderStore } from "@/sidebar-tasks/taskManualOrder.js";
import { buildTaskSelectionTarget, useTaskSelectionStore } from "@/sidebar-tasks/taskSelection.js";

export interface TaskTriageScopeValue {
  scopeId: string;
  /** Manual order is on for this list (Folders, Manual sort). */
  isReorderable: () => boolean;
  /** The list nests tasks: a row can be dropped into another row or beside it (specs/nested-sessions-hierarchy.md). */
  canMoveInTree: () => boolean;
  /** Drops a task into / before / after another task of this list. */
  moveInTree: (taskId: string, targetTaskId: string, placement: "before" | "after" | "into") => void;
  /** Moves a task before/after another task of this list and stores the order. */
  reorder: (taskId: string, targetTaskId: string, placement: "before" | "after") => void;
  /** The visible neighbor for Move up / Move down, or null at the edge. */
  neighborOf: (taskId: string, direction: -1 | 1) => string | null;
}

const TaskTriageScopeContext = createContext<TaskTriageScopeValue | null>(null);

export function useTaskTriageScope(): TaskTriageScopeValue | null {
  return useContext(TaskTriageScopeContext);
}

export function TaskTriageScope({
  tasks,
  remoteSessionId,
  remoteSessionIdOf,
  pinnedTaskIds,
  manualScopeKey,
  arrangedTaskIds,
  onMoveInTree,
  children,
}: {
  /** Visible rows in display order. */
  tasks: readonly OrvletTaskMeta[];
  remoteSessionId?: string;
  /** Per-row remote session for cross-project lists (Timeline). */
  remoteSessionIdOf?: (task: OrvletTaskMeta) => string | undefined;
  pinnedTaskIds?: ReadonlySet<string>;
  /** Set when Manual sort applies: the project identity the order is stored under. */
  manualScopeKey?: string | null;
  /** Full arranged order (including rows the attention filter hides), for stable manual moves. */
  arrangedTaskIds?: readonly string[];
  /** Set when the list nests tasks; receives every drop (the list decides tree move or manual reorder). */
  onMoveInTree?: (taskId: string, targetTaskId: string, placement: "before" | "after" | "into") => void;
  children: ReactNode;
}) {
  const scopeId = useId();
  const setScope = useTaskSelectionStore((state) => state.setScope);
  const latest = useRef({ tasks, manualScopeKey, arrangedTaskIds, onMoveInTree });
  latest.current = { tasks, manualScopeKey, arrangedTaskIds, onMoveInTree };

  useEffect(() => {
    setScope(
      scopeId,
      tasks.map((task) =>
        buildTaskSelectionTarget(task, {
          remoteSessionId: remoteSessionIdOf?.(task) ?? remoteSessionId,
          pinned: pinnedTaskIds?.has(task.taskId) ?? false,
        }),
      ),
    );
  }, [pinnedTaskIds, remoteSessionId, remoteSessionIdOf, scopeId, setScope, tasks]);
  useEffect(() => () => setScope(scopeId, null), [scopeId, setScope]);

  const isReorderable = useCallback(() => Boolean(latest.current.manualScopeKey), []);
  const reorder = useCallback(
    (taskId: string, targetTaskId: string, placement: "before" | "after") => {
      const { manualScopeKey: scopeKey, arrangedTaskIds: arranged, tasks: rows } = latest.current;
      if (!scopeKey) return;
      const ids = arranged ?? rows.map((task) => task.taskId);
      useManualTaskOrderStore
        .getState()
        .setScopeOrder(scopeKey, moveTaskRelative(ids, taskId, targetTaskId, placement));
    },
    [],
  );
  const canMoveInTree = useCallback(() => latest.current.onMoveInTree !== undefined, []);
  const moveInTree = useCallback(
    (taskId: string, targetTaskId: string, placement: "before" | "after" | "into") =>
      latest.current.onMoveInTree?.(taskId, targetTaskId, placement),
    [],
  );
  const neighborOf = useCallback((taskId: string, direction: -1 | 1) => {
    const rows = latest.current.tasks;
    const index = rows.findIndex((task) => task.taskId === taskId);
    return index < 0 ? null : (rows[index + direction]?.taskId ?? null);
  }, []);
  const value = useMemo(
    () => ({ scopeId, isReorderable, canMoveInTree, moveInTree, reorder, neighborOf }),
    [canMoveInTree, isReorderable, moveInTree, neighborOf, reorder, scopeId],
  );
  return <TaskTriageScopeContext.Provider value={value}>{children}</TaskTriageScopeContext.Provider>;
}

/** Module-level: the row being dragged for reordering (dataTransfer is unreadable during dragover). */
let activeReorderDrag: { scopeId: string; taskId: string } | null = null;

export const SIDEBAR_TASK_REORDER_MIME = "application/x-orvlet-sidebar-task-reorder";

export function beginTaskReorderDrag(
  scope: TaskTriageScopeValue | null,
  taskId: string,
  dataTransfer: DataTransfer,
): boolean {
  if (!scope?.isReorderable() && !scope?.canMoveInTree()) return false;
  activeReorderDrag = { scopeId: (scope as TaskTriageScopeValue).scopeId, taskId };
  dataTransfer.setData(SIDEBAR_TASK_REORDER_MIME, taskId);
  return true;
}

export function endTaskReorderDrag(): void {
  activeReorderDrag = null;
}

/** The dragged task id when a reorder drag of this scope is over a row of the same scope. */
export function getActiveReorderDragTaskId(scope: TaskTriageScopeValue | null): string | null {
  return scope && activeReorderDrag?.scopeId === scope.scopeId ? activeReorderDrag.taskId : null;
}

export function useIsTaskSelected(task: Pick<OrvletTaskMeta, "taskId" | "workspacePath" | "workspaceIdentity">): boolean {
  const key = buildTaskEntityKey(task);
  return useTaskSelectionStore((state) => state.selectedKeys.includes(key));
}
