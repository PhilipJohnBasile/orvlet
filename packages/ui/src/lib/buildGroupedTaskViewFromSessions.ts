// Grouped client projection: the server returns the original grouping structure, and tasks-index task rows are the permanent source,
// sessions-index is replayed in real time for activity/detail, ultimately producing the same result as the old OrvletGroupedTaskView.
// Ordering comes from taskIndexRepo.queryGroupedTaskView, but the service path is (normalize* written back to sqlite)
// Changed to read-only in-memory: members/top nodes missing sort_order follow the same rule (added_at / createdAt order,
// max+STEP) to derive a display order, without persisting; when the user drags to save, applyGroupedTaskViewOrder persists the full set.
import type {
  OrvletGroupedTaskView,
  OrvletGroupedTaskViewNode,
  OrvletGroupedTaskViewStructure,
  OrvletGroupedTaskViewStructureMember,
  OrvletTaskListItem,
} from "@orvlet/services";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { mergeTaskIndexRowsWithSessions } from "@/v4/buildTaskListResultFromSessions.js";

// and matches taskIndexRepo GROUPED_TASK_ORDER_STEP.
const GROUPED_TASK_ORDER_STEP = 1000;

function memberTaskKey(params: { workspaceKey: string; taskId: string }): string {
  return `${params.workspaceKey}\u0000${params.taskId}`;
}

function taskKeyOf(task: OrvletTaskMeta): string {
  return memberTaskKey({
    workspaceKey: buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
    taskId: task.taskId,
  });
}

/** and taskIndexRepo.taskOrderNodeKey The match ( node_key = JSON.stringify([workspaceKey, taskId]). */
function taskOrderMapKey(task: OrvletTaskMeta): string {
  return `task:${JSON.stringify([
    buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
    task.taskId,
  ])}`;
}

function nodeMapKey(node: OrvletGroupedTaskViewNode): string {
  return node.type === "group" ? `group:${node.group.id}` : taskOrderMapKey(node.task);
}

function compareGroupedNodes(
  left: OrvletGroupedTaskViewNode,
  right: OrvletGroupedTaskViewNode,
): number {
  const leftOrder = left.sortOrder ?? 0;
  const rightOrder = right.sortOrder ?? 0;
  if (leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }
  return nodeMapKey(left).localeCompare(nodeMapKey(right));
}

/** Members in the group: already sort_order Lack of use; Lack of added_at The order is max Repair the memory order. */
function sortGroupTasks(
  tasks: OrvletTaskListItem[],
  membersByTaskKey: Map<string, OrvletGroupedTaskViewStructureMember>,
): OrvletTaskListItem[] {
  const resolvedOrderByTaskKey = new Map<string, number>();
  let maxOrder = 0;
  const missing: Array<{ task: OrvletTaskListItem; addedAt: number; key: string }> = [];
  for (const task of tasks) {
    const key = taskKeyOf(task);
    const member = membersByTaskKey.get(key);
    if (member && member.sortOrder !== null) {
      resolvedOrderByTaskKey.set(key, member.sortOrder);
      maxOrder = Math.max(maxOrder, member.sortOrder);
    } else {
      missing.push({ task, addedAt: member?.addedAt ?? task.createdAt, key });
    }
  }
  missing.sort((left, right) => {
    if (right.addedAt !== left.addedAt) {
      return right.addedAt - left.addedAt;
    }
    return left.key.localeCompare(right.key);
  });
  let nextOrder = maxOrder;
  for (const entry of missing) {
    nextOrder += GROUPED_TASK_ORDER_STEP;
    resolvedOrderByTaskKey.set(entry.key, nextOrder);
  }
  return [...tasks].sort((left, right) => {
    const leftOrder = resolvedOrderByTaskKey.get(taskKeyOf(left)) ?? 0;
    const rightOrder = resolvedOrderByTaskKey.get(taskKeyOf(right)) ?? 0;
    if (leftOrder !== rightOrder) {
      return leftOrder - rightOrder;
    }
    return taskKeyOf(left).localeCompare(taskKeyOf(right));
  });
}

interface BuildGroupedTaskViewParams {
  structure: OrvletGroupedTaskViewStructure;
  /** tasks-index active/pinned/archived Three permanent divisions task Go together. */
  taskIndexItems: OrvletTaskMeta[];
  /** sessions-index Meeting of the Father activity/detail, only enrich the permanent life. */
  sessions: OrvletTaskMeta[];
  /** Authority of service pin/archive id The group ( grouped The viewing line = non- pinned non- archived). */
  pinnedIds: ReadonlySet<string>;
  archivedIds: ReadonlySet<string>;
  /** tasks-index permanent removal tombstone; Priority to all task row/session detail. */
  deletedIds?: ReadonlySet<string>;
}

/** client join: The group structure + task rows + session details → with the old listGroupedTaskView The same view. */
export function buildGroupedTaskViewFromSessions(
  params: BuildGroupedTaskViewParams,
): OrvletGroupedTaskView {
  const { structure } = params;
  const activeTaskByKey = new Map<string, OrvletTaskListItem>();
  const taskRows = mergeTaskIndexRowsWithSessions({
    taskIndexItems: params.taskIndexItems,
    sessions: params.sessions,
  });
  for (const task of taskRows) {
    // sessions-index It may be retained deleted session; deleted It is all grouped
    // membership The previous negative guard, cannot depend on archivedIds Lack of guessing that it is still a normal task.
    if (params.deletedIds?.has(task.taskId)) {
      continue;
    }
    if (params.pinnedIds.has(task.taskId) || params.archivedIds.has(task.taskId)) {
      continue;
    }
    activeTaskByKey.set(taskKeyOf(task), task);
  }

  const membersByTaskKey = new Map(
    structure.members.map((member) => [memberTaskKey(member), member]),
  );
  const membersByGroupId = new Map<string, OrvletGroupedTaskViewStructureMember[]>();
  for (const member of structure.members) {
    const groupMembers = membersByGroupId.get(member.groupId) ?? [];
    groupMembers.push(member);
    membersByGroupId.set(member.groupId, groupMembers);
  }
  const topOrderByMapKey = new Map<string, number>();
  for (const order of structure.topLevelOrders) {
    const mapKey =
      order.type === "group"
        ? `group:${order.groupId}`
        : `task:${JSON.stringify([order.workspaceKey, order.taskId])}`;
    topOrderByMapKey.set(mapKey, order.sortOrder);
  }

  const nodes: OrvletGroupedTaskViewNode[] = structure.groups.map((group) => {
    const groupTasks = (membersByGroupId.get(group.id) ?? [])
      .map((member) => activeTaskByKey.get(memberTaskKey(member)))
      .filter((task): task is OrvletTaskListItem => Boolean(task));
    const order = topOrderByMapKey.get(`group:${group.id}`);
    return {
      type: "group",
      group,
      tasks: sortGroupTasks(groupTasks, membersByTaskKey),
      ...(order !== undefined ? { sortOrder: order } : {}),
    };
  });

  for (const [taskKey, task] of activeTaskByKey) {
    // Members of any group (including invisible) bootstrap: the group does not appear at the top — it is in accordance with the rules of service exclusion.
    if (membersByTaskKey.has(taskKey)) {
      continue;
    }
    const order = topOrderByMapKey.get(taskOrderMapKey(task));
    nodes.push({
      type: "task",
      task,
      ...(order !== undefined ? { sortOrder: order } : {}),
    });
  }

  // The upper layer failure nod memory correction ( normalizeGroupedTopNodeOrders read-only version: createdAt The order → max+STEP.
  const missingNodes = nodes
    .filter((node) => node.sortOrder === undefined)
    .sort((left, right) => {
      const leftCreated = left.type === "group" ? left.group.createdAt : left.task.createdAt;
      const rightCreated = right.type === "group" ? right.group.createdAt : right.task.createdAt;
      if (rightCreated !== leftCreated) {
        return rightCreated - leftCreated;
      }
      return nodeMapKey(left).localeCompare(nodeMapKey(right));
    });
  let nextSortOrder = structure.topLevelOrders.reduce(
    (max, order) => Math.max(max, order.sortOrder),
    0,
  );
  for (const node of missingNodes) {
    nextSortOrder += GROUPED_TASK_ORDER_STEP;
    node.sortOrder = nextSortOrder;
  }

  nodes.sort(compareGroupedNodes);
  return { nodes };
}
