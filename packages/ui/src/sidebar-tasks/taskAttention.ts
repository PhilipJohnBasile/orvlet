// "Needs attention" ranking for sidebar task rows (specs/sidebar-organization.md, "Sort modes and
// the Needs attention filter"). Pure: reads only the task row and its live activity sidecar.
// Waiting and unread come from the keyboard navigation's definition (collectAttentionTasks, used by
// the "next task needing attention" shortcut); the sidebar adds the live permission/input counts and
// errored tasks, which the row already shows.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { collectAttentionTasks, isTaskMarkedCompleted } from "@/lib/taskAttentionNavigation.js";
import { deriveTaskLeadingIndicator } from "@/lib/taskListItemPresentation.js";
import { getTaskListAttention, getTaskListRowActivity } from "@/v4/taskListRowActivity.js";

export type TaskAttentionLevel = "waiting" | "error" | "unread" | "none";

const ATTENTION_RANK: Record<TaskAttentionLevel, number> = {
  waiting: 0,
  error: 1,
  unread: 2,
  none: 3,
};

/** Waiting for an approval or an answer, then errored, then unread; everything else is "none". */
export function resolveTaskAttentionLevel(task: OrvletTaskMeta): TaskAttentionLevel {
  // A task the user marked completed is out of Needs attention (specs/task-quick-actions.md §3).
  if (isTaskMarkedCompleted(task)) return "none";
  const reason = collectAttentionTasks([task])[0]?.reason;
  if (reason === "approval" || reason === "question" || getTaskListAttention(task) !== null) {
    return "waiting";
  }
  if (deriveTaskLeadingIndicator(task, getTaskListRowActivity(task)) === "error") {
    return "error";
  }
  return reason === "unread" ? "unread" : "none";
}

export function taskNeedsAttention(task: OrvletTaskMeta): boolean {
  return resolveTaskAttentionLevel(task) !== "none";
}

export function getTaskAttentionRank(task: OrvletTaskMeta): number {
  return ATTENTION_RANK[resolveTaskAttentionLevel(task)];
}

/**
 * Stable attention ordering: rank first, then the caller's order (the Updated/Created comparator
 * the list already uses, so running tasks keep their place inside a rank).
 */
export function sortTasksByAttention<T extends OrvletTaskMeta>(
  tasks: readonly T[],
  fallbackCompare?: (left: T, right: T) => number,
): T[] {
  const ranked = tasks.map((task, index) => ({ task, index, rank: getTaskAttentionRank(task) }));
  ranked.sort((left, right) => {
    if (left.rank !== right.rank) {
      return left.rank - right.rank;
    }
    const fallback = fallbackCompare ? fallbackCompare(left.task, right.task) : 0;
    return fallback !== 0 ? fallback : left.index - right.index;
  });
  return ranked.map((entry) => entry.task);
}

export function filterTasksNeedingAttention<T extends OrvletTaskMeta>(tasks: readonly T[]): T[] {
  return tasks.filter(taskNeedsAttention);
}
