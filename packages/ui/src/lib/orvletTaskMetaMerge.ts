import type { OrvletTaskMeta } from "@orvlet/shared";

function hasOwnTaskMetaField<T extends keyof OrvletTaskMeta>(task: OrvletTaskMeta, key: T) {
  return Object.prototype.hasOwnProperty.call(task, key);
}

function isPlaceholderTaskTitle(title: string): boolean {
  const normalizedTitle = title.trim().toLocaleLowerCase();
  return normalizedTitle.length === 0 || normalizedTitle === "new session";
}

function resolveMergedTaskTitle(preferredTask: OrvletTaskMeta, fallbackTask: OrvletTaskMeta): string {
  if (fallbackTask.titleOverridden && !preferredTask.titleOverridden) {
    return fallbackTask.title;
  }
  // session/send is ACKed immediately; the first ACK after readSession may arrive before first_input sets the project title.
  // At this point the snapshot brings back the agent's presumed placeholder `New session`; if its updatedAt was updated, the old logic will
  // The optimistic title from the user query is short. Here only an empty title or a default placeholder must not overwrite a real title; a generated title is overwritten as usual.
  if (isPlaceholderTaskTitle(preferredTask.title) && !isPlaceholderTaskTitle(fallbackTask.title)) {
    return fallbackTask.title;
  }
  return preferredTask.title;
}

export function mergeTaskWithOptimisticMeta(
  task: OrvletTaskMeta,
  optimisticTask: OrvletTaskMeta,
): OrvletTaskMeta {
  const shouldKeepOptimisticTask =
    optimisticTask.updatedAt > task.updatedAt ||
    (optimisticTask.updatedAt === task.updatedAt &&
      optimisticTask.title.length > task.title.length);
  const preferredTask = shouldKeepOptimisticTask ? optimisticTask : task;
  const fallbackTask = shouldKeepOptimisticTask ? task : optimisticTask;

  const unreadAt = hasOwnTaskMetaField(optimisticTask, "unreadAt")
    ? optimisticTask.unreadAt
    : (preferredTask.unreadAt ?? fallbackTask.unreadAt);

  // The user's nesting (specs/nested-sessions-hierarchy.md, "Moving and ordering") is owned by the task index, like the
  // done flag: the side that carries a `siblingOrder` has it, the first (newer) argument first, whichever side is older.
  const treeSource = task.siblingOrder !== undefined
    ? task
    : optimisticTask.siblingOrder !== undefined
      ? optimisticTask
      : undefined;
  return {
    ...preferredTask,
    ...(treeSource ? { parentTaskId: treeSource.parentTaskId, siblingOrder: treeSource.siblingOrder } : {}),
    changeSummary: preferredTask.changeSummary ?? fallbackTask.changeSummary,
    model: preferredTask.model ?? fallbackTask.model,
    provider: preferredTask.provider ?? fallbackTask.provider,
    title: resolveMergedTaskTitle(preferredTask, fallbackTask),
    titleOverridden:
      preferredTask.titleOverridden === true || fallbackTask.titleOverridden === true
        ? true
        : (preferredTask.titleOverridden ?? fallbackTask.titleOverridden),
    // The remote control page's `in operation` state relies on task.meta.status as the unfinished runtime state.
    // Optimistic metadata updatedAt updated; if it has no status, it will overwrite the persisted status with undefined,
    // The final list errors when idle; returning the completed status here prevents running/completed/error from being overwritten by optimistic state.
    status: preferredTask.status ?? fallbackTask.status,
    unreadAt,
    // The task index owns the done flag (0 = not completed); a source without the field keeps it.
    completedAt: hasOwnTaskMetaField(optimisticTask, "completedAt")
      ? optimisticTask.completedAt
      : (preferredTask.completedAt ?? fallbackTask.completedAt),
  };
}

export function mergeTaskMetaCandidates(
  ...candidates: Array<OrvletTaskMeta | null | undefined>
): OrvletTaskMeta | undefined {
  let merged: OrvletTaskMeta | undefined;
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    merged = merged ? mergeTaskWithOptimisticMeta(candidate, merged) : candidate;
  }
  return merged;
}
