import type { OrvletTaskMeta } from "@orvlet/shared";
import type {
  PendingInteractionSummary,
  SessionSummary,
  SessionWorkflowActivity,
} from "@orvlet/shared/orvlet-protocol-v4";

// UI-only sidecar: does not enter shared task meta/schema and is not written back to tasks-index.
// The field name uses a clear internal prefix to avoid the caller mistaking it for a persisted task property.
const TASK_LIST_ROW_ACTIVITY_FIELD = "__orvletSessionActivity" as const;

export interface TaskListRowActivity {
  phase: SessionSummary["phase"];
  lastActivityAt: number;
  hasBackgroundWork: boolean;
  pendingInteractions?: PendingInteractionSummary;
  /** Sidebar workflow running-line data; absent when there is no run. */
  workflowActivity?: SessionWorkflowActivity;
  providerBrand?: string;
  startupPhase?: string;
  parkedOnSubagents?: boolean;
  activeSubagentCount?: number;
}

export type TaskListMetaWithActivity = OrvletTaskMeta & {
  [TASK_LIST_ROW_ACTIVITY_FIELD]: TaskListRowActivity;
};

export function attachTaskListRowActivity<T extends OrvletTaskMeta>(
  task: T,
  activity: TaskListRowActivity,
): T & TaskListMetaWithActivity {
  return {
    ...task,
    [TASK_LIST_ROW_ACTIVITY_FIELD]: activity,
  };
}

export function getTaskListRowActivity(task: OrvletTaskMeta): TaskListRowActivity | null {
  const activity = (task as Partial<TaskListMetaWithActivity>)[TASK_LIST_ROW_ACTIVITY_FIELD];
  return activity ?? null;
}

/** Only sessions-index is trusted for the real-time phase; a leftover status=running in tasks-index is not a historical task. */
function isTaskListRowRunning(task: OrvletTaskMeta): boolean {
  const phase = getTaskListRowActivity(task)?.phase;
  return phase === "prewarming" || phase === "running";
}

/**
 * The list's running-layer membership is determined by: the round is running (prewarming/running) **or** it has background work (hasBackgroundWork).
 *
 * A Dynamic Workflow run with Background Work — the session phase has already returned completedSuccess,
 * but each run's progress keeps updating lastActivityAt. The running layer only looks at phase; the two runs of one Session
 * both fall on updatedAt. Non-running layers are ordered, and progressive events are separated by bash / equally.
 * The symbols only recognize phase (isTaskListRowRunning); it is only the ordering level.
 */
export function isTaskListRowActive(task: OrvletTaskMeta): boolean {
  return isTaskListRowRunning(task) || getTaskListRowActivity(task)?.hasBackgroundWork === true;
}

export function getTaskListAttention(
  task: OrvletTaskMeta,
): { kind: "permission" | "userInput"; count: number } | null {
  const summary = getTaskListRowActivity(task)?.pendingInteractions;
  if (!summary) {
    return null;
  }
  const count = summary.permissionCount + summary.userInputCount;
  if (count === 0) {
    return null;
  }
  return {
    kind: summary.userInputCount > 0 ? "userInput" : "permission",
    count,
  };
}

export function mergeTaskListMembershipFields(
  activityTask: OrvletTaskMeta,
  membershipTask: OrvletTaskMeta,
): OrvletTaskMeta {
  const activity = getTaskListRowActivity(activityTask);
  if (!activity) {
    return membershipTask;
  }
  const membershipOwnsUnreadAt = Object.prototype.hasOwnProperty.call(membershipTask, "unreadAt");
  // rename/pin/archive/unread of tasks-index: the response carries its own updatedAt/status,
  // However, sidebar activity and Updated ordering live only in sessions-index; the mutation only covers membership/meta
  // fields, so it cannot replace the whole row; otherwise tasks without real activity would jump or be lost in the real-time phase.
  return attachTaskListRowActivity(
    {
      ...activityTask,
      ...membershipTask,
      createdAt: activityTask.createdAt,
      updatedAt: activity.lastActivityAt,
      status: activityTask.status,
      unreadAt: membershipOwnsUnreadAt ? membershipTask.unreadAt : activityTask.unreadAt,
    },
    activity,
  );
}
