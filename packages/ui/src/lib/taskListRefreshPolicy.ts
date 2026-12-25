import type { OrvletWorkspaceTaskListChanged } from "@orvlet/shared";

type TaskListMembershipWorkspaceEventReason =
  | "task_archived"
  | "task_unarchived"
  | "task_pinned"
  | "task_unpinned";

const TASK_LIST_MEMBERSHIP_REASONS = new Set<OrvletWorkspaceTaskListChanged["reason"]>([
  "task_archived",
  "task_unarchived",
  "task_pinned",
  "task_unpinned",
]);

function isTaskListMembershipWorkspaceEvent<
  T extends Pick<OrvletWorkspaceTaskListChanged, "reason">,
>(
  event: T,
): event is T & {
  reason: TaskListMembershipWorkspaceEventReason;
} {
  return TASK_LIST_MEMBERSHIP_REASONS.has(event.reason);
}

/**
 * The sidebar attributions go to the tasks-index and pin/archive/unread; sessions-index only supplements detail,
 * with membershipVersion driving the weight. unread (setTaskUnread) and rename go to task_meta_changed;
 * sessions-index does not carry unread, and task_meta_changed is also included in the affiliate weighting signal (low frequency).
 * task_created will increase the tasks-index weight and must submit a task row/grouped order replacement;
 * you cannot rely only on sessions-index detail or the old query-cache increased amount of input.
 * task_model_changed (not related to attributions; clearly excluded —
 * it was previously mixed with task_meta_changed;
 * cutting one model will fully bump membershipVersion, and all instance lists are linked to the weight.
 */
export function shouldRefetchTaskListMembershipForWorkspaceEvent(
  event: Pick<OrvletWorkspaceTaskListChanged, "reason">,
): boolean {
  // After deletion, sessions-index may continue to release the session from the CLI store;
  // task_deleted must be joined as a deleted tombstone; it cannot be removed with a single query-cache deletion.
  return (
    isTaskListMembershipWorkspaceEvent(event) ||
    // After the sidebar change authority is moved to the tasks-index row, task_created is no longer just a session meta event.
    // If the membership/task-row promise is not changed, the new row has landed in SQLite but the old collection will continue to be displayed.
    event.reason === "task_created" ||
    event.reason === "task_meta_changed" ||
    event.reason === "task_deleted"
  );
}
