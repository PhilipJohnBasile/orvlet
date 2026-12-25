// Pure pieces of bulk and scoped sidebar actions (specs/sidebar-organization.md, "Multi-select and
// bulk actions"): the runner that reports successes and failures, and the scoped selections.
import type { OrvletTaskMeta } from "@orvlet/shared";

export const INACTIVE_TASK_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const BULK_CONCURRENCY = 4;

export interface BulkRunResult<T> {
  succeeded: T[];
  failed: T[];
}

/** Runs `action` for every target (a few at a time) and never stops at the first failure. */
export async function runBulkTaskAction<T>(
  targets: readonly T[],
  action: (target: T) => Promise<unknown>,
  onError?: (target: T, error: unknown) => void,
): Promise<BulkRunResult<T>> {
  const succeeded: T[] = [];
  const failed: T[] = [];
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const target = targets[next++] as T;
      try {
        await action(target);
        succeeded.push(target);
      } catch (error) {
        failed.push(target);
        onError?.(target, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, targets.length) }, worker));
  // Report in the caller's order regardless of completion order.
  const order = new Map(targets.map((target, index) => [target, index]));
  const byOrder = (left: T, right: T) => (order.get(left) ?? 0) - (order.get(right) ?? 0);
  return { succeeded: succeeded.sort(byOrder), failed: failed.sort(byOrder) };
}

/**
 * "Archive inactive": the automatic-archive rule (`archiveStaleTasks`) applied to a project's
 * unpinned, unarchived tasks — completed, read, and not updated for `days` days.
 */
export function selectInactiveTasks(
  tasks: readonly OrvletTaskMeta[],
  now: number,
  days: number = INACTIVE_TASK_DAYS,
): OrvletTaskMeta[] {
  const cutoff = now - Math.max(1, Math.floor(days)) * DAY_MS;
  return tasks.filter(
    (task) =>
      (task.status === "completed" || task.status === "stopped") && typeof task.unreadAt !== "number" && task.updatedAt < cutoff,
  );
}

/** Members of one collection among a project's tasks, from the collection projection. */
export function selectCollectionTasks(
  tasks: readonly OrvletTaskMeta[],
  collectionIdByTaskKey: Readonly<Record<string, string>>,
  collectionId: string,
  keyOf: (task: OrvletTaskMeta) => string,
): OrvletTaskMeta[] {
  return tasks.filter((task) => collectionIdByTaskKey[keyOf(task)] === collectionId);
}
