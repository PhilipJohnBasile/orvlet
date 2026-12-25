/**
 * Keyboard task navigation (specs/keyboard-navigation.md). Pure: callers pass the task lists they
 * already read (sessions indexes, the current project's task list cache).
 */
import type { OrvletTaskMeta } from "@orvlet/shared";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";

export type TaskAttentionReason = "approval" | "question" | "unread";

export interface TaskAttentionTarget {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  reason: TaskAttentionReason;
  since: number;
}

type AttentionTaskLike = Pick<
  OrvletTaskMeta,
  "taskId" | "workspacePath" | "workspaceIdentity" | "pendingInteraction" | "updatedAt" | "unreadAt"
> & { archived?: boolean; completedAt?: number };

const REASON_ORDER: Record<TaskAttentionReason, number> = { approval: 0, question: 1, unread: 2 };

function workspaceKey(task: { workspacePath: string; workspaceIdentity?: string }): string {
  return task.workspaceIdentity?.trim() || task.workspacePath;
}

/** The user's done flag (specs/task-quick-actions.md §3); 0 or absent is not completed. */
export function isTaskMarkedCompleted(task: { completedAt?: number }): boolean {
  return typeof task.completedAt === "number" && task.completedAt > 0;
}

/**
 * Tasks that need the user, most urgent first: waiting approvals, then waiting questions, then unread
 * results; within a reason the oldest first. A task appears once, with its most urgent reason. When
 * `activeWorkspace` is given, the unread group lists that project's unread tasks before every other
 * project's (oldest first inside each group), so stepping finishes the open project before crossing
 * to another one; approvals and questions keep their global order.
 */
export function collectAttentionTasks(
  tasks: Iterable<AttentionTaskLike>,
  activeWorkspace?: { workspacePath: string; workspaceIdentity?: string },
): TaskAttentionTarget[] {
  const byTask = new Map<string, TaskAttentionTarget>();
  for (const task of tasks) {
    if (task.archived === true) continue;
    let target: TaskAttentionTarget | null = null;
    if (task.pendingInteraction) {
      target = {
        taskId: task.taskId,
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        reason: task.pendingInteraction.kind === "permission" ? "approval" : "question",
        since: task.updatedAt,
      };
    } else if (typeof task.unreadAt === "number" && !isTaskMarkedCompleted(task)) {
      target = {
        taskId: task.taskId,
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        reason: "unread",
        since: task.unreadAt,
      };
    }
    if (!target) continue;
    const key = `${workspaceKey(task)}\u0000${task.taskId}`;
    const existing = byTask.get(key);
    if (!existing || REASON_ORDER[target.reason] < REASON_ORDER[existing.reason]) byTask.set(key, target);
  }
  const activeKey = activeWorkspace ? workspaceKey(activeWorkspace) : null;
  const unreadGroup = (target: TaskAttentionTarget): number =>
    activeKey !== null && target.reason === "unread" && workspaceKey(target) !== activeKey ? 1 : 0;
  return [...byTask.values()].sort(
    (left, right) =>
      REASON_ORDER[left.reason] - REASON_ORDER[right.reason] ||
      unreadGroup(left) - unreadGroup(right) ||
      left.since - right.since ||
      left.taskId.localeCompare(right.taskId),
  );
}

/** The next task needing attention after the open one (wrapping), so repeated presses visit each. */
export function pickNextAttentionTask(
  targets: readonly TaskAttentionTarget[],
  activeTaskId: string | null | undefined,
): TaskAttentionTarget | null {
  if (targets.length === 0) return null;
  const activeIndex = activeTaskId ? targets.findIndex((task) => task.taskId === activeTaskId) : -1;
  if (activeIndex < 0) return targets[0] ?? null;
  if (targets.length === 1) return null;
  return targets[(activeIndex + 1) % targets.length] ?? null;
}

/** "Go to task N": the Nth entry (1-based) of a list, or null. */
export function resolveGoToTaskId(taskIds: readonly string[], position: number): string | null {
  if (!Number.isInteger(position) || position < 1) return null;
  return taskIds[position - 1] ?? null;
}

/** Sidebar task rows (list and grouped views) that are rendered and visible, in on-screen order. */
const SIDEBAR_TASK_ROW_SELECTOR = "[data-task-item-key], [data-grouped-task-key]";

export function visibleSidebarTaskRows(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(SIDEBAR_TASK_ROW_SELECTOR)].filter(
    (element) => element.offsetParent !== null,
  );
}

/**
 * Opens the Nth visible sidebar task through the row's own click path (task selection, unread
 * clearing, temporary chat confirmation). Returns false when there is no such row.
 */
export function activateSidebarTaskRow(root: ParentNode, position: number): boolean {
  const rows = visibleSidebarTaskRows(root);
  const row = Number.isInteger(position) && position >= 1 ? rows[position - 1] : undefined;
  if (!row) return false;
  row.click();
  return true;
}

/** Unread tasks of every open project (the task list cache holds every loaded project). */
export function collectUnreadTasks(tasks: Iterable<OrvletTaskMeta>): OrvletTaskMeta[] {
  const seen = new Set<string>();
  const unread: OrvletTaskMeta[] = [];
  for (const task of tasks) {
    if (typeof task.unreadAt !== "number") continue;
    const key = buildTaskEntityKey(task);
    if (seen.has(key)) continue;
    seen.add(key);
    unread.push(task);
  }
  return unread;
}

