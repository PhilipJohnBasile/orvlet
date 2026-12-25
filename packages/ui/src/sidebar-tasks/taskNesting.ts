// Nested tasks in a project's task list (specs/nested-sessions-hierarchy.md). A task whose agent
// started another task shows it right below itself, indented, in the order the list already has;
// collapsing the parent hides its descendants. A task whose parent is not in the list (archived,
// pinned elsewhere, filtered out) is shown at the top level, so no task ever disappears.
import type { OrvletTaskMeta } from "@orvlet/shared";

type Nestable = Pick<OrvletTaskMeta, "taskId" | "parentTaskId" | "siblingOrder">;

export interface NestedTaskRow<T extends Nestable> {
  task: T;
  depth: number;
  childCount: number;
  expanded: boolean;
}

/** Deepest indentation shown; deeper tasks keep this depth. */
export const MAX_NESTED_TASK_DEPTH = 4;

export function nestTaskRows<T extends Nestable>(
  arranged: readonly T[],
  isCollapsed: (taskId: string) => boolean,
): NestedTaskRow<T>[] {
  const present = new Set(arranged.map((task) => task.taskId));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const task of arranged) {
    const parent = task.parentTaskId;
    if (parent && parent !== task.taskId && present.has(parent)) {
      const list = children.get(parent) ?? [];
      list.push(task);
      children.set(parent, list);
    } else {
      roots.push(task);
    }
  }
  // Children the user ordered come first, by that order; the others keep the list's own order after them.
  for (const [parent, list] of children) children.set(parent, orderSiblings(list));
  const rows: NestedTaskRow<T>[] = [];
  const placed = new Set<string>();
  const countDescendants = (taskId: string, seen: Set<string>): number => {
    let count = 0;
    for (const child of children.get(taskId) ?? []) {
      if (seen.has(child.taskId)) continue;
      seen.add(child.taskId);
      count += 1 + countDescendants(child.taskId, seen);
    }
    return count;
  };
  const visit = (task: T, depth: number, visible: boolean) => {
    if (placed.has(task.taskId)) return;
    placed.add(task.taskId);
    const childCount = countDescendants(task.taskId, new Set([task.taskId]));
    const expanded = childCount > 0 && !isCollapsed(task.taskId);
    if (visible) rows.push({ task, depth: Math.min(depth, MAX_NESTED_TASK_DEPTH), childCount, expanded });
    for (const child of children.get(task.taskId) ?? []) visit(child, depth + 1, visible && expanded);
  };
  for (const root of roots) visit(root, 0, true);
  // A parent cycle has no root; show those tasks at the top level instead of dropping them.
  for (const task of arranged) visit(task, 0, true);
  return rows;
}

/** Siblings in display order: the user's `siblingOrder` first (ascending), then the rest in list order. */
export function orderSiblings<T extends Pick<OrvletTaskMeta, "siblingOrder">>(siblings: readonly T[]): T[] {
  const ordered = siblings.filter((task) => task.siblingOrder !== undefined);
  const rest = siblings.filter((task) => task.siblingOrder === undefined);
  ordered.sort((left, right) => (left.siblingOrder ?? 0) - (right.siblingOrder ?? 0));
  return [...ordered, ...rest];
}

export type TaskTreeDropPlacement = "before" | "after" | "into";

export interface TaskTreeUpdate {
  taskId: string;
  parentTaskId: string | null;
  siblingOrder: number;
}

function descendantIds<T extends Nestable>(arranged: readonly T[], rootId: string): Set<string> {
  const found = new Set<string>();
  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const task of arranged) {
      if (task.parentTaskId === current && !found.has(task.taskId)) {
        found.add(task.taskId);
        queue.push(task.taskId);
      }
    }
  }
  return found;
}

/**
 * The updates a drop makes (specs/nested-sessions-hierarchy.md, "Moving and ordering"): `into` nests the
 * dragged task as the last child of the target; `before`/`after` put it next to the target among the
 * target's siblings (the target's parent, or the top level). Every task of the destination sibling group is
 * renumbered 0..n-1 so the order is explicit. Null when nothing changes or the drop is not allowed (onto
 * itself or onto one of its own nested tasks). `topLevel` is true when the drop landed among top-level
 * rows, whose order is the list's own (time or Manual order), not `siblingOrder`.
 */
export function planTaskTreeMove<T extends Nestable>(
  arranged: readonly T[],
  movedId: string,
  targetId: string,
  placement: TaskTreeDropPlacement,
): { updates: TaskTreeUpdate[]; topLevel: boolean } | null {
  const moved = arranged.find((task) => task.taskId === movedId);
  const target = arranged.find((task) => task.taskId === targetId);
  if (!moved || !target || movedId === targetId) return null;
  if (descendantIds(arranged, movedId).has(targetId)) return null;
  const present = new Set(arranged.map((task) => task.taskId));
  const parentOf = (task: T): string | null =>
    task.parentTaskId && task.parentTaskId !== task.taskId && present.has(task.parentTaskId) ? task.parentTaskId : null;
  const destinationParent = placement === "into" ? targetId : parentOf(target);
  const siblings = orderSiblings(arranged.filter((task) => task.taskId !== movedId && parentOf(task) === destinationParent));
  const insertAt =
    placement === "into"
      ? siblings.length
      : siblings.findIndex((task) => task.taskId === targetId) + (placement === "after" ? 1 : 0);
  const sequence = [...siblings.slice(0, insertAt), moved, ...siblings.slice(insertAt)];
  const updates: TaskTreeUpdate[] = [];
  sequence.forEach((task, index) => {
    const unchanged = task.siblingOrder === index && parentOf(task) === destinationParent;
    if (!unchanged) updates.push({ taskId: task.taskId, parentTaskId: destinationParent, siblingOrder: index });
  });
  if (destinationParent === null) {
    // Top level: only a dragged nested task changes (it leaves its parent); the list's own order places it.
    if (parentOf(moved) === null) return null;
    return { updates: [{ taskId: movedId, parentTaskId: null, siblingOrder: 0 }], topLevel: true };
  }
  return updates.length > 0 ? { updates, topLevel: false } : null;
}
