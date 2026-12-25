// The list on the left: tasks-index determines permanent membership; sessions-index overlays real-time activity/detail.
// Keeping the function pure: Project/Timeline/Pinned/Archived/Grouped share the same field authority.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { matchesTaskListMembershipKind } from "@orvlet/shared/orvlet-protocol-v4";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { compareOrvletTaskListItems } from "@/lib/taskListOrdering.js";
import { attachTaskListRowActivity, getTaskListRowActivity } from "@/v4/taskListRowActivity.js";

type TaskListKind = "pinned" | "archived" | "timeline" | "active";
type TaskListSortBy = "created" | "updated";

interface BuildTaskListParams {
  /** The three permanent divisions of tasks-index (active/pinned/archived) together cover all tasks. */
  taskIndexItems: OrvletTaskMeta[];
  /** sessions-index activity/detail overlay; it only covers the permanent lifecycle. */
  sessions: OrvletTaskMeta[];
  kind: TaskListKind;
  /** Authoritative service pin/archive id set (persisted in tasks-index.sqlite). */
  pinnedIds: ReadonlySet<string>;
  archivedIds: ReadonlySet<string>;
  /** tasks-index permanent-removal tombstone; these do not belong to any list kind. */
  deletedIds?: ReadonlySet<string>;
  search?: string;
  sortBy: TaskListSortBy;
  /** the upper limits; undefined = all (expanded). */
  limit?: number;
  /**
   * taskId → unreadAt (same source as the tasks-index organization; pin/archive are parallel).
   * The sessions-index schema does not carry unread; when the list is built it is joined into meta.
   */
  unreadAtByTaskId?: ReadonlyMap<string, number>;
  /** taskId → terminal status (the tasks-index history ends here; only cold starts store the summary). */
  terminalStatusByTaskId?: ReadonlyMap<
    string,
    Extract<OrvletTaskMeta["status"], "completed" | "error" | "stopped">
  >;
  /** taskId → previous task-index manual title; applied only when session meta's titleOverridden !== true. */
  titleOverrideByTaskId?: ReadonlyMap<string, string>;
  /** taskId -> cronAutomationId (the data comes from the tasks-index; SessionSummary does not carry it). */
  cronAutomationIdByTaskId?: ReadonlyMap<string, string>;
}

interface BuildTaskListResult {
  items: OrvletTaskMeta[];
  total: number;
}

function mergeTaskIndexRowWithSession(
  taskIndexTask: OrvletTaskMeta,
  sessionTask: OrvletTaskMeta,
): OrvletTaskMeta {
  const activity = getTaskListRowActivity(sessionTask);
  const sessionTitle = sessionTask.title.trim();
  const sessionTitleWins =
    sessionTitle.length > 0 &&
    (sessionTask.titleOverridden === true || taskIndexTask.titleOverridden !== true);
  const titleOverridden =
    sessionTask.titleOverridden === true || taskIndexTask.titleOverridden === true
      ? true
      : undefined;
  const merged: OrvletTaskMeta = {
    ...taskIndexTask,
    title: sessionTitleWins ? sessionTask.title : taskIndexTask.title,
    titleOverridden,
    // session activity is the source of truth for creation/real-time activity time and end time; the task row is used only where the summary lacks them.
    createdAt: sessionTask.createdAt || taskIndexTask.createdAt,
    updatedAt: (activity?.lastActivityAt ?? sessionTask.updatedAt) || taskIndexTask.updatedAt,
    status: sessionTask.status ?? taskIndexTask.status,
    forkedFromTaskId: sessionTask.forkedFromTaskId ?? taskIndexTask.forkedFromTaskId,
    // Pending interaction belongs to the current session's project; the summary field has arrived, but the old persisted value must be deleted while idle.
    pendingInteraction: sessionTask.pendingInteraction,
  };
  return activity ? attachTaskListRowActivity(merged, activity) : merged;
}

/**
 * Behavior is left to the tasks-index at field-level join. The summary is preserved where the task reference is absent; session-only cold summaries
 * must not enter the permanent list, and the new short window is handled by the existing optimistic/live overlay.
 */
export function mergeTaskIndexRowsWithSessions(params: {
  taskIndexItems: OrvletTaskMeta[];
  sessions: OrvletTaskMeta[];
}): OrvletTaskMeta[] {
  const sessionByEntityKey = new Map(
    params.sessions.map((session) => [buildTaskEntityKey(session), session]),
  );
  return params.taskIndexItems.map((task) => {
    const session = sessionByEntityKey.get(buildTaskEntityKey(task));
    return session ? mergeTaskIndexRowWithSession(task, session) : task;
  });
}

/** unreadAt join: use the value from the tasks-index map when present and from meta when absent, to avoid the initial flash. */
export function joinTaskListUnreadAt(
  tasks: OrvletTaskMeta[],
  unreadAtByTaskId: ReadonlyMap<string, number> | undefined,
): OrvletTaskMeta[] {
  return joinTaskListMembershipMeta(tasks, { unreadAtByTaskId });
}

function joinTaskListMembershipMeta(
  tasks: OrvletTaskMeta[],
  params: {
    unreadAtByTaskId?: ReadonlyMap<string, number>;
    terminalStatusByTaskId?: ReadonlyMap<
      string,
      Extract<OrvletTaskMeta["status"], "completed" | "error" | "stopped">
    >;
    titleOverrideByTaskId?: ReadonlyMap<string, string>;
    cronAutomationIdByTaskId?: ReadonlyMap<string, string>;
  },
): OrvletTaskMeta[] {
  const {
    unreadAtByTaskId,
    terminalStatusByTaskId,
    titleOverrideByTaskId,
    cronAutomationIdByTaskId,
  } = params;
  if (
    unreadAtByTaskId === undefined &&
    (!terminalStatusByTaskId || terminalStatusByTaskId.size === 0) &&
    (!titleOverrideByTaskId || titleOverrideByTaskId.size === 0) &&
    (!cronAutomationIdByTaskId || cronAutomationIdByTaskId.size === 0)
  ) {
    return tasks;
  }
  return tasks.map((task) => {
    const activity = getTaskListRowActivity(task);
    const unreadAt = unreadAtByTaskId?.get(task.taskId);
    const terminalStatus = terminalStatusByTaskId?.get(task.taskId);
    const titleOverride =
      task.titleOverridden === true ? undefined : titleOverrideByTaskId?.get(task.taskId);
    const cronAutomationId = cronAutomationIdByTaskId?.get(task.taskId);
    const shouldUpdateUnread =
      unreadAtByTaskId !== undefined &&
      (unreadAt !== task.unreadAt || (unreadAt === undefined && task.unreadAt !== undefined));
    // v4 Cold start stored summaries Maybe not yet activity sidecar, Only from
    // tasks-index Complete history terminal status; once sessions-index has been projected activity, All real time terminals
    // It’s all of it, it’s no longer old tasks-index of error/completed the reverse cover.
    const shouldUpdateStatus =
      activity === null &&
      terminalStatus !== undefined &&
      (task.status === undefined || (terminalStatus === "error" && task.status === "completed"));
    const shouldUpdateTitle =
      titleOverride !== undefined &&
      (task.title !== titleOverride || task.titleOverridden !== true);
    const shouldUpdateCronAutomationId =
      cronAutomationId !== undefined && cronAutomationId !== task.cronAutomationId;
    if (
      !shouldUpdateUnread &&
      !shouldUpdateStatus &&
      !shouldUpdateTitle &&
      !shouldUpdateCronAutomationId
    ) {
      return task;
    }
    return {
      ...task,
      ...(shouldUpdateUnread ? { unreadAt } : {}),
      ...(shouldUpdateStatus ? { status: terminalStatus } : {}),
      ...(shouldUpdateTitle ? { title: titleOverride, titleOverridden: true } : {}),
      // sessions-index The Cold summary Not included cron identity; must be tasks-index join Return to,
      // Otherwise the database is marked as a timely task, the side bar is transmitted to React of meta Not yet passed isCronTask.
      ...(shouldUpdateCronAutomationId ? { cronAutomationId } : {}),
    };
  });
}

/** Client Filter/ordered/Page, Production and Old listTaskList the same form { items, total }. */
export function buildTaskListResult(params: BuildTaskListParams): BuildTaskListResult {
  const query = params.search?.trim().toLocaleLowerCase() ?? "";
  const rows = mergeTaskIndexRowsWithSessions({
    taskIndexItems: params.taskIndexItems,
    sessions: params.sessions,
  });
  const tasks = joinTaskListMembershipMeta(rows, {
    unreadAtByTaskId: params.unreadAtByTaskId,
    terminalStatusByTaskId: params.terminalStatusByTaskId,
    titleOverrideByTaskId: params.titleOverrideByTaskId,
    cronAutomationIdByTaskId: params.cronAutomationIdByTaskId,
  });
  const filtered = tasks.filter((task) => {
    // CLI session store does not physically purge with the archive list "permanent delete"; if not applied first
    // deleted The negative membership, Cold start sessions-index It will be considered unfair archived Ordinary task resurrection.
    if (params.deletedIds?.has(task.taskId)) return false;
    const pinned = params.pinnedIds.has(task.taskId);
    const archived = params.archivedIds.has(task.taskId);
    if (!matchesTaskListMembershipKind({ pinned, archived }, params.kind)) return false;
    if (query && !task.title.toLocaleLowerCase().includes(query)) return false;
    return true;
  });
  filtered.sort((a, b) => compareOrvletTaskListItems(a, b, params.sortBy));
  const total = filtered.length;
  const items = params.limit === undefined ? filtered : filtered.slice(0, params.limit);
  return { items, total };
}
