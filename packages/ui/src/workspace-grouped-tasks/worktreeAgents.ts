// Per-worktree agent activity (ledger row 2563): several agents may work in one worktree. The
// sidebar counts the agents that are working there now and warns when two of them changed the same
// file in the same worktree. Pure: the caller passes the task rows it already holds; nothing here
// starts, stops or edits a task.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { getTaskListRowActivity } from "@/v4/taskListRowActivity.js";

export interface WorktreeAgentOverlap {
  /** The changed file, as the task change summary records it. */
  path: string;
  /** Ids of the working agents that changed it. */
  taskIds: string[];
}

export interface WorktreeAgentSummary {
  /** Agents whose turn is running, prewarming or waiting for the user in this worktree. */
  runningAgentCount: number;
  /** Running agent ids, in list order. */
  runningTaskIds: string[];
  /** Files changed by more than one running agent; empty when their work does not overlap. */
  overlaps: WorktreeAgentOverlap[];
}

/** A working agent: a running turn or one that is waiting for an approval or an answer. */
export function isWorkingAgent(task: OrvletTaskMeta): boolean {
  const activity = getTaskListRowActivity(task);
  if (!activity) return false;
  if (activity.phase === "running" || activity.phase === "prewarming") return true;
  const pending = activity.pendingInteractions;
  return (pending?.permissionCount ?? 0) + (pending?.userInputCount ?? 0) > 0;
}

function changedPaths(
  task: OrvletTaskMeta,
  recentFileEdits?: Readonly<Record<string, readonly string[]>>,
): string[] {
  const unique = new Set<string>();
  for (const file of task.changeSummary?.files ?? []) {
    const path = file.path.trim();
    if (path) unique.add(path);
  }
  // The activity ledger knows files the task index does not record (it records them at turn end).
  for (const path of recentFileEdits?.[task.taskId] ?? []) {
    const trimmed = path.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique];
}

/**
 * Count the working agents of one worktree and find the files more than one of them changed. An
 * overlap needs a file recorded for two different working tasks; a task's own repeated writes never
 * count as an overlap.
 */
export function summarizeWorktreeAgents(
  tasks: readonly OrvletTaskMeta[],
  options: {
    maxOverlaps?: number;
    /** Recent file edits per task from the Local Host's activity ledger. */
    recentFileEditsByTaskId?: Readonly<Record<string, readonly string[]>>;
  } = {},
): WorktreeAgentSummary {
  const uniqueTasks = new Map<string, OrvletTaskMeta>();
  for (const task of tasks) uniqueTasks.set(task.taskId, task);
  const working = [...uniqueTasks.values()].filter(isWorkingAgent);
  const byPath = new Map<string, string[]>();
  for (const task of working) {
    for (const path of changedPaths(task, options.recentFileEditsByTaskId)) {
      const ids = byPath.get(path) ?? [];
      if (!ids.includes(task.taskId)) ids.push(task.taskId);
      byPath.set(path, ids);
    }
  }
  const overlaps = [...byPath]
    .filter(([, ids]) => ids.length > 1)
    .map(([path, taskIds]) => ({ path, taskIds }))
    .sort((left, right) => left.path.localeCompare(right.path))
    .slice(0, options.maxOverlaps ?? 5);
  return {
    runningAgentCount: working.length,
    runningTaskIds: working.map((task) => task.taskId),
    overlaps,
  };
}
