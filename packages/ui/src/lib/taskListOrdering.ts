import type { OrvletTaskMeta } from "@orvlet/shared";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";

type TaskListTimeSortBy = "created" | "updated";

interface TaskListSortableItem {
  taskId: string;
  createdAt: number;
  updatedAt: number;
}

function compareTaskListItemsByTime(
  left: TaskListSortableItem,
  right: TaskListSortableItem,
  sortBy: TaskListTimeSortBy,
): number {
  if (sortBy === "created") {
    if (right.createdAt !== left.createdAt) {
      return right.createdAt - left.createdAt;
    }
    if (right.updatedAt !== left.updatedAt) {
      return right.updatedAt - left.updatedAt;
    }
    return right.taskId.localeCompare(left.taskId);
  }

  if (right.updatedAt !== left.updatedAt) {
    return right.updatedAt - left.updatedAt;
  }
  if (right.createdAt !== left.createdAt) {
    return right.createdAt - left.createdAt;
  }
  return right.taskId.localeCompare(left.taskId);
}

/**
 * Two layers of task order: run the task overall top and set it stable according to the time created, not running the task then subordinate to the user’s time preference.
 *
 * and operating task and fork child Replacement of renewal updatedAt. if running The layer is reading
 * updatedAt (Includes sub-level ranges), each flow/The tool event will allow the two lines to interchange locations.
 * Members of the operating layer include both the round in running task, It also includes work on the back (such as dynamic workflow) run)of task:
 * The latter round has been taken over but the activity time is still advanced by the background event, not entering the operating layer will repeat the same type of switching.
 */
function compareTaskListItemsWithRunningFirst<T extends TaskListSortableItem>(
  left: T,
  right: T,
  sortBy: TaskListTimeSortBy,
  isRunning: (task: T) => boolean,
): number {
  const leftRunning = isRunning(left);
  const rightRunning = isRunning(right);
  if (leftRunning !== rightRunning) {
    return leftRunning ? -1 : 1;
  }
  if (leftRunning) {
    if (right.createdAt !== left.createdAt) {
      return right.createdAt - left.createdAt;
    }
    // running It is forbidden to updatedAt to win; taskId It is not stable with the change of events tie-break.
    return right.taskId.localeCompare(left.taskId);
  }
  return compareTaskListItemsByTime(left, right, sortBy);
}

export function compareOrvletTaskListItems(
  left: OrvletTaskMeta,
  right: OrvletTaskMeta,
  sortBy: TaskListTimeSortBy,
): number {
  return compareTaskListItemsWithRunningFirst(left, right, sortBy, isTaskListRowActive);
}
