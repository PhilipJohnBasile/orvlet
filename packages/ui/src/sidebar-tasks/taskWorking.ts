// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 3143 and 3208: which sidebar tasks fold into the Working section. A task is working while its turn
// runs, or while it waits on subagents, workflow runs, monitors, shell commands (a dev server left running
// does not count: it is filtered where the activity is built) or a watched pull request. It returns to the
// active list the moment it finishes, fails, or needs an approval or an answer. Pure.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";
import { resolveTaskAttentionLevel } from "@/sidebar-tasks/taskAttention.js";

export function isTaskWorking(task: OrvletTaskMeta, watchedTaskIds: ReadonlySet<string>): boolean {
  const attention = resolveTaskAttentionLevel(task);
  if (attention === "waiting" || attention === "error") return false;
  return isTaskListRowActive(task) || watchedTaskIds.has(task.taskId);
}

/** Splits an ordered list; both halves keep the order they came in. */
export function partitionWorkingTasks<T extends OrvletTaskMeta>(
  tasks: readonly T[],
  watchedTaskIds: ReadonlySet<string>,
): { active: T[]; working: T[] } {
  const active: T[] = [];
  const working: T[] = [];
  for (const task of tasks) (isTaskWorking(task, watchedTaskIds) ? working : active).push(task);
  return { active, working };
}
