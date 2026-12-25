/* eslint-disable max-lines -- The grouped view hook centralizes maintenance of the optimistic overlay, order preservation and ungrouped persistence; it keeps the state shared across several hooks for the same view. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import type {
  OrvletGroupedTaskView,
  OrvletGroupedTaskViewOrderInput,
  OrvletGroupedTaskViewStructure,
  OrvletGroupedTaskViewTopLevelNodeRef,
  OrvletTaskGroup,
  OrvletTaskGroupColor,
} from "@orvlet/services";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useLocalWorkspaceScopes } from "@/hooks/useLocalWorkspaceScopes.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { logger } from "@/logger.js";
import { buildGroupedTaskViewFromSessions } from "@/lib/buildGroupedTaskViewFromSessions.js";
import { mergeTaskListMembershipFields } from "@/v4/taskListRowActivity.js";
import { fetchTaskListMembershipSets } from "@/lib/taskListMembershipSets.js";
import { useTaskListMembershipVersion } from "@/v4/taskListMembershipVersion.js";
import { useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import { selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { buildTaskEntityKey, buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { mergeTaskWithOptimisticMeta } from "@/lib/orvletTaskMetaMerge.js";
import {
  useWorkspaceTaskOptimisticOverlayByWorkspaceKey,
  type WorkspaceOptimisticTaskOverlay,
} from "@/hooks/workspaceTaskListOptimisticOverlay.js";
import { moveTaskToGroupStart } from "@/workspace-grouped-tasks/view.js";
import { areStabilizedValuesEquivalent } from "@/v4/taskListItemStabilization.js";
import { taskKey as groupedTaskKey } from "@/workspace-grouped-tasks/ids.js";
import { useTaskCollectionStore } from "@/store/taskCollectionStore.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { offerCollectionRemovalUndo } from "@/sidebar-tasks/collectionUndo.js";
import { bumpTaskListMembershipVersion } from "@/v4/taskListMembershipVersion.js";

function applyPromotedGroupPlacements(
  view: OrvletGroupedTaskView,
  promotedDraftByTaskKey: ReadonlyMap<
    string,
    WorkspaceOptimisticTaskOverlay["promotedGroupedDraftTaskByTaskId"][string]
  >,
  optimisticTaskByKey: ReadonlyMap<string, OrvletTaskMeta>,
): OrvletGroupedTaskView {
  let nextView = view;
  for (const [taskKey, promotedDraft] of promotedDraftByTaskKey) {
    if (promotedDraft.placement.type === "top") {
      const rootIndex = nextView.nodes.findIndex(
        (node) => node.type === "task" && buildTaskEntityKey(node.task) === taskKey,
      );
      if (rootIndex <= 0) continue;
      // When sessions-index and the grouped structure arrive out of order, the out-of-order task is temporarily appended to the end.
      // Keep incrementing before a draft rises to the root/top position, to avoid the same row first dropping to the bottom and then returning to the top.
      const nodes = [...nextView.nodes];
      const [rootTask] = nodes.splice(rootIndex, 1);
      if (rootTask) nodes.unshift(rootTask);
      nextView = { nodes };
      continue;
    }
    const task = optimisticTaskByKey.get(taskKey);
    if (!task) {
      continue;
    }
    if (isTaskFirstInGroup(nextView, taskKey, promotedDraft.placement.groupId)) {
      continue;
    }
    nextView = moveTaskToGroupStart(nextView, {
      activeTaskKey: groupedTaskKey(task),
      groupId: promotedDraft.placement.groupId,
    });
  }
  return nextView;
}

function findTaskInGroupedView(
  view: OrvletGroupedTaskView,
  taskEntityKey: string,
): OrvletTaskMeta | undefined {
  for (const node of view.nodes) {
    if (node.type === "group") {
      const task = node.tasks.find((candidate) => buildTaskEntityKey(candidate) === taskEntityKey);
      if (task) return task;
      continue;
    }
    if (buildTaskEntityKey(node.task) === taskEntityKey) return node.task;
  }
  return undefined;
}

function isTaskFirstInGroup(
  view: OrvletGroupedTaskView,
  taskEntityKey: string,
  groupId: string,
): boolean {
  const group = view.nodes.find((node) => node.type === "group" && node.group.id === groupId);
  return Boolean(
    group?.type === "group" &&
    group.tasks[0] &&
    buildTaskEntityKey(group.tasks[0]) === taskEntityKey,
  );
}

function buildWorkspaceScopes(workspaceTabs: WorkspaceTabState[]) {
  return workspaceTabs.map((tab) => ({
    workspacePath: tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity,
    workspacePurpose: tab.workspacePurpose,
  }));
}

function collectViewWorkspaceScopes(
  view: OrvletGroupedTaskView,
): Array<{ workspacePath: string; workspaceIdentity?: string }> {
  const workspaceScopes = new Map<string, { workspacePath: string; workspaceIdentity?: string }>();
  const addTask = (task: OrvletTaskMeta) => {
    const workspaceKey = buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity);
    workspaceScopes.set(workspaceKey, {
      workspacePath: task.workspacePath,
      workspaceIdentity: task.workspaceIdentity,
    });
  };

  for (const node of view.nodes) {
    if (node.type === "group") {
      node.tasks.forEach(addTask);
      continue;
    }
    addTask(node.task);
  }

  return [...workspaceScopes.values()];
}

function mergeGroupedTaskViewWithOptimistic(params: {
  view: OrvletGroupedTaskView;
  optimisticOverlays: Iterable<WorkspaceOptimisticTaskOverlay>;
  visibleMissingTaskKeys: ReadonlySet<string>;
}): OrvletGroupedTaskView {
  const optimisticTaskByKey = new Map<string, OrvletTaskMeta>();
  const placementTaskByKey = new Map<string, OrvletTaskMeta>();
  const promotedDraftByTaskKey = new Map<
    string,
    WorkspaceOptimisticTaskOverlay["promotedGroupedDraftTaskByTaskId"][string]
  >();

  for (const node of params.view.nodes) {
    if (node.type === "group") {
      for (const task of node.tasks) placementTaskByKey.set(buildTaskEntityKey(task), task);
      continue;
    }
    placementTaskByKey.set(buildTaskEntityKey(node.task), node.task);
  }

  for (const overlay of params.optimisticOverlays) {
    for (const task of overlay.tasks) {
      const taskKey = buildTaskEntityKey(task);
      optimisticTaskByKey.set(taskKey, task);
      placementTaskByKey.set(taskKey, task);
      // The optimistic overlay is a cross-hook object; while it runs, old tests and old calls may not yet
      // promotedGroupedDraftTaskByTaskId. This is a field-incompatible placeholder, avoiding the grouped merge phase
      // due to missing information about the draft's location; when information is missing, it is normally the parent level of the optimistic task.
    }
    for (const [taskId, promotedDraft] of Object.entries(
      overlay.promotedGroupedDraftTaskByTaskId ?? {},
    )) {
      promotedDraftByTaskKey.set(
        buildTaskEntityKey({
          taskId,
          workspacePath: promotedDraft.workspacePath,
          workspaceIdentity: promotedDraft.workspaceIdentity,
        }),
        promotedDraft,
      );
    }
  }

  if (optimisticTaskByKey.size === 0 && promotedDraftByTaskKey.size === 0) {
    return params.view;
  }

  const visibleTaskKeys = new Set<string>();
  let changed = false;
  const nodes = params.view.nodes.map((node) => {
    if (node.type === "group") {
      let tasksChanged = false;
      const tasks = node.tasks.map((task) => {
        const taskKey = buildTaskEntityKey(task);
        visibleTaskKeys.add(taskKey);
        const optimisticTask = optimisticTaskByKey.get(taskKey);
        if (!optimisticTask) {
          return task;
        }
        tasksChanged = true;
        // A grouped optimistic meta cannot cover the whole sessions-index object.
        // Otherwise, even though sort_order clearly has not changed, the time/phase will be contaminated by tasks-index time.
        // The minimal grouped draft overlay has an empty title; the whole object is open
        // It will keep using the sessions-index title as the original title. On the first click, task meta fields are authoritatively merged,
        // Keep the membership/activity fields from sessions-index.
        return mergeTaskListMembershipFields(
          task,
          mergeTaskWithOptimisticMeta(task, optimisticTask),
        );
      });
      if (!tasksChanged) {
        return node;
      }
      changed = true;
      return { ...node, tasks };
    }

    const taskKey = buildTaskEntityKey(node.task);
    visibleTaskKeys.add(taskKey);
    const optimisticTask = optimisticTaskByKey.get(taskKey);
    if (!optimisticTask) {
      return node;
    }
    changed = true;
    return {
      ...node,
      task: mergeTaskListMembershipFields(
        node.task,
        mergeTaskWithOptimisticMeta(node.task, optimisticTask),
      ),
    };
  });

  const missingVisibleTasks = [...optimisticTaskByKey.entries()]
    .filter(
      ([taskKey]) => params.visibleMissingTaskKeys.has(taskKey) && !visibleTaskKeys.has(taskKey),
    )
    .map(([, task]) => task)
    .sort((left, right) => {
      if (right.updatedAt !== left.updatedAt) {
        return right.updatedAt - left.updatedAt;
      }
      if (right.createdAt !== left.createdAt) {
        return right.createdAt - left.createdAt;
      }
      return right.taskId.localeCompare(left.taskId);
    });

  if (missingVisibleTasks.length === 0) {
    return applyPromotedGroupPlacements(
      changed ? { nodes } : params.view,
      promotedDraftByTaskKey,
      placementTaskByKey,
    );
  }

  const groupMissingTasksByGroupId = new Map<string, OrvletTaskMeta[]>();
  const topMissingTasks: OrvletTaskMeta[] = [];
  for (const task of missingVisibleTasks) {
    const promotedDraft = promotedDraftByTaskKey.get(buildTaskEntityKey(task));
    if (promotedDraft?.placement.type === "group") {
      const groupTasks = groupMissingTasksByGroupId.get(promotedDraft.placement.groupId) ?? [];
      groupTasks.push(task);
      groupMissingTasksByGroupId.set(promotedDraft.placement.groupId, groupTasks);
      continue;
    }
    topMissingTasks.push(task);
  }

  const nodesWithGroupDraftTasks = nodes.map((node) => {
    if (node.type !== "group") {
      return node;
    }
    const groupTasks = groupMissingTasksByGroupId.get(node.group.id);
    if (!groupTasks?.length) {
      return node;
    }
    return { ...node, tasks: [...groupTasks, ...node.tasks] };
  });
  const missingGroupTasksWithoutGroup = [...groupMissingTasksByGroupId.entries()]
    .filter(([, tasks]) => tasks.length > 0)
    .flatMap(([groupId, tasks]) =>
      nodes.some((node) => node.type === "group" && node.group.id === groupId) ? [] : tasks,
    );

  // A grouped view only shows the previous sqlite query result; the first task is written locally as optimistic
  // cache. The service starts from a snapshot to avoid flashing "New session"; the broadcast is delayed, causing the grouped list to be reopened
  // or the next full update to see the new task. It is only marked by the grouped hook as a temporarily visible optimistic task,
  // Avoid archiving/restoring other local cache errors at the grouped top; tasks raised from a grouped draft
  // It is also a temporary entity group/top Location until sqlite The order is saved.
  return applyPromotedGroupPlacements(
    {
      nodes: [
        ...topMissingTasks.concat(missingGroupTasksWithoutGroup).map((task) => ({
          type: "task" as const,
          task,
        })),
        ...nodesWithGroupDraftTasks,
      ],
    },
    promotedDraftByTaskKey,
    placementTaskByKey,
  );
}

function collectGroupedViewTaskKeys(view: OrvletGroupedTaskView): Set<string> {
  const taskKeys = new Set<string>();
  for (const node of view.nodes) {
    if (node.type === "group") {
      for (const task of node.tasks) {
        taskKeys.add(buildTaskEntityKey(task));
      }
      continue;
    }
    taskKeys.add(buildTaskEntityKey(node.task));
  }
  return taskKeys;
}

export function shouldHideGroupedTaskContent(params: {
  initialized: boolean;
  loading: boolean;
  hasNodes: boolean;
  /**
   * The gate should only stop the first screen. Once the list has painted and
   * then returns to hidden mode, the user sees the whole grouped view flash —
   * ancestor re-renders and backbone repairs land here. After one paint, keep
   * rendering the previous list: old data is better than empty.
   */
  hasPaintedOnce?: boolean;
}): boolean {
  if (params.hasPaintedOnce) {
    return false;
  }
  return !params.initialized || (params.loading && !params.hasNodes);
}

function isGroupedTaskViewInitialized(params: {
  remoteDataInitialized: boolean;
  hydratingEndpointKeys: readonly string[];
  /**
   * This gate is only responsible for the first screen. Previously it read the
   * current hydrating state directly, so every tool result in a running task
   * re-reviewed the list (loading=true), the gate closed, and the whole grouped
   * view was removed again and again — the left sidebar group list trembled.
   * Once ready, it stays ready permanently; background updates no longer
   * return to the front screen.
   */
  previouslyInitialized?: boolean;
}): boolean {
  if (params.previouslyInitialized) {
    return true;
  }
  return params.remoteDataInitialized && params.hydratingEndpointKeys.length === 0;
}

/**
 * grouped structure/membership by the key Single cache.
 *
 * When switching to a group view, hook Loaded and sessions-index The first will be joined refresh; The old cache is only saved
 * The results are completed, all cache miss Everyone asks for everything workspace, causes RPC The storm and the loading constantly change.
 * This is kept at the same time Promise, and use generation/sequence Stop failure or old key The late result returns to the cache.
 */
class GroupedRemoteDataSingleFlight<T> {
  private generation = 0;
  private requestSequence = 0;
  private completed: { key: string; value: T } | null = null;
  private readonly inFlightByKey = new Map<
    string,
    {
      generation: number;
      latestRequestSequence: number;
      promise: Promise<T> | null;
    }
  >();

  load(key: string, fetchValue: () => Promise<T>): Promise<T> {
    const requestSequence = this.requestSequence + 1;
    this.requestSequence = requestSequence;
    if (this.completed?.key === key) {
      return Promise.resolve(this.completed.value);
    }

    const generation = this.generation;
    const existing = this.inFlightByKey.get(key);
    if (existing?.generation === generation && existing.promise) {
      existing.latestRequestSequence = requestSequence;
      return existing.promise;
    }

    const inFlight = {
      generation,
      latestRequestSequence: requestSequence,
      promise: null as Promise<T> | null,
    };
    const promise = Promise.resolve()
      .then(fetchValue)
      .then((value) => {
        if (
          this.generation === generation &&
          this.requestSequence === inFlight.latestRequestSequence
        ) {
          this.completed = { key, value };
        }
        return value;
      })
      .finally(() => {
        if (this.inFlightByKey.get(key)?.promise === promise) {
          this.inFlightByKey.delete(key);
        }
      });
    inFlight.promise = promise;
    this.inFlightByKey.set(key, inFlight);
    return promise;
  }

  isCurrent(key: string, value: T): boolean {
    return this.completed?.key === key && this.completed.value === value;
  }

  invalidate(): void {
    this.generation += 1;
    this.completed = null;
    this.inFlightByKey.clear();
  }
}

function prependTaskGroupToView(
  view: OrvletGroupedTaskView,
  group: OrvletTaskGroup,
): OrvletGroupedTaskView {
  if (view.nodes.some((node) => node.type === "group" && node.group.id === group.id)) {
    return view;
  }
  const minimumSortOrder = view.nodes.reduce(
    (minimum, node) => Math.min(minimum, node.sortOrder ?? 0),
    0,
  );
  return {
    nodes: [
      {
        type: "group",
        group,
        tasks: [],
        sortOrder: minimumSortOrder - 1000,
      },
      ...view.nodes,
    ],
  };
}

function reconcileGroupedOptimisticTaskKeys(params: {
  view: OrvletGroupedTaskView;
  optimisticOverlays: Iterable<WorkspaceOptimisticTaskOverlay>;
  previousVisibleMissingTaskKeys: ReadonlySet<string>;
}): Set<string> {
  const groupedViewTaskKeys = collectGroupedViewTaskKeys(params.view);
  const optimisticTaskKeys = new Set<string>();
  const nextVisibleMissingTaskKeys = new Set<string>();

  for (const overlay of params.optimisticOverlays) {
    for (const task of overlay.tasks) {
      const taskKey = buildTaskEntityKey(task);
      optimisticTaskKeys.add(taskKey);
      if (overlay.activeTaskId === task.taskId && !groupedViewTaskKeys.has(taskKey)) {
        nextVisibleMissingTaskKeys.add(taskKey);
      }
    }
  }

  for (const taskKey of params.previousVisibleMissingTaskKeys) {
    if (groupedViewTaskKeys.has(taskKey) || !optimisticTaskKeys.has(taskKey)) {
      continue;
    }
    nextVisibleMissingTaskKeys.add(taskKey);
  }

  return nextVisibleMissingTaskKeys;
}

function groupedNodeIdentityKey(node: OrvletGroupedTaskView["nodes"][number]): string {
  if (node.type === "group") {
    return `group:${node.group.id}`;
  }
  return `task:${buildTaskWorkspaceKey(node.task.workspacePath, node.task.workspaceIdentity)}:${node.task.taskId}`;
}

function areGroupedNodesEquivalent(
  previous: OrvletGroupedTaskView["nodes"][number],
  next: OrvletGroupedTaskView["nodes"][number],
): boolean {
  if (previous.type !== next.type || previous.sortOrder !== next.sortOrder) {
    return false;
  }
  if (previous.type === "group" && next.type === "group") {
    // Comparing with structures JSON.stringify: group meta by IPC/join after reconstruction key The order does not guarantee stability
    // Comparison of characters will make the equal price judgment permanent false, Node stabilization silence degenerates into every new reference.
    if (!areStabilizedValuesEquivalent(previous.group, next.group)) {
      return false;
    }
    // The objects are from sessions-index Compound layer (reference has been stabilized)+ joinTaskListUnreadAt (and not changed,
    // Reference is equal to the same content.
    return (
      previous.tasks.length === next.tasks.length &&
      next.tasks.every((task, index) => task === previous.tasks[index])
    );
  }
  return previous.type === "task" && next.type === "task" && previous.task === next.task;
}

/**
 * Each grouped refresh rebuilds the whole view object tree, even if the
 * content does not change (or only one node changes), so every group/task
 * gets a new reference and the whole rendering re-runs — the sidebar group
 * list appears to reload. Node-level reference stabilization here: an equal
 * node reuses the old object; when the whole tree is equal, return the old
 * view (setState bails out on the same reference).
 */
function stabilizeGroupedView(
  previous: OrvletGroupedTaskView,
  next: OrvletGroupedTaskView,
): OrvletGroupedTaskView {
  if (previous.nodes.length === 0) {
    return next;
  }
  const previousByKey = new Map(previous.nodes.map((node) => [groupedNodeIdentityKey(node), node]));
  let identical = previous.nodes.length === next.nodes.length;
  const nodes = next.nodes.map((node, index) => {
    const previousNode = previousByKey.get(groupedNodeIdentityKey(node));
    if (previousNode && areGroupedNodesEquivalent(previousNode, node)) {
      if (identical && previous.nodes[index] !== previousNode) {
        identical = false;
      }
      return previousNode;
    }
    identical = false;
    return node;
  });
  return identical ? previous : { nodes };
}

function nodeToTopLevelRef(
  node: OrvletGroupedTaskView["nodes"][number],
): OrvletGroupedTaskViewTopLevelNodeRef {
  if (node.type === "group") {
    return { type: "group", groupId: node.group.id };
  }
  return {
    type: "task",
    task: {
      workspacePath: node.task.workspacePath,
      workspaceIdentity: node.task.workspaceIdentity,
      taskId: node.task.taskId,
    },
  };
}

function viewToOrderInput(params: { view: OrvletGroupedTaskView }): OrvletGroupedTaskViewOrderInput {
  return {
    workspaceScopes: collectViewWorkspaceScopes(params.view),
    topLevelNodes: params.view.nodes.map(nodeToTopLevelRef),
    groups: params.view.nodes
      .filter((node) => node.type === "group")
      .map((node) => ({
        groupId: node.group.id,
        taskRefs: node.tasks.map((task) => ({
          workspacePath: task.workspacePath,
          workspaceIdentity: task.workspaceIdentity,
          taskId: task.taskId,
        })),
      })),
  };
}

/**
 * Overloaded grouped View cache (click) scope The signature of the bottle).
 *
 * Grouped is the only view that keeps the entire list in a component-instance
 * useState; timeline/pinned render once from the module-level query cache. On
 * ancestor re-render / HMR reload, grouped would return "empty view + gate
 * closed until two RPCs return" — the group list flashes fully. Here the
 * authoritative view stays at module level, so a reload can paint immediately
 * and RPC only handles crossing.
 *
 * Dirty-read window (an accepted contract, not a defect): the cache is written
 * only on successful refresh, never proactively invalidated. During component
 * removal, deletions / archives / group changes do not evict the cache, so
 * those stale rows stay visible and clickable until the effect-triggered
 * refresh returns — a one-RPC window, a fixed compromise of "old data is
 * better than empty"; if dirty-click feedback arrives, consider adding a TTL
 * to cache entries or downgrading to a placeholder instead of widening the
 * window.
 */
const GROUPED_VIEW_CACHE_MAX_KEYS = 8;
const groupedViewCacheBySignature = new Map<string, OrvletGroupedTaskView>();

function readCachedGroupedView(signature: string): OrvletGroupedTaskView | undefined {
  return groupedViewCacheBySignature.get(signature);
}

function writeCachedGroupedView(signature: string, view: OrvletGroupedTaskView): void {
  groupedViewCacheBySignature.delete(signature);
  groupedViewCacheBySignature.set(signature, view);
  while (groupedViewCacheBySignature.size > GROUPED_VIEW_CACHE_MAX_KEYS) {
    const oldestKey = groupedViewCacheBySignature.keys().next().value;
    if (oldestKey === undefined) break;
    groupedViewCacheBySignature.delete(oldestKey);
  }
}

export function useGroupedTaskView(params: { workspaceTabs: WorkspaceTabState[] }) {
  const services = useBaseWorkspaceServices();
  const { intl } = useOrvletIntl();
  // grouped It is still local workspace-only, but task facts It must also come from the window Controller, cannot be
  // Renderer otherwise sessions-index join. The group structure/Continue to go local task service, Avoid capacity expansion.
  const localWorkspaceTabs = useLocalWorkspaceScopes({
    workspaceTabs: params.workspaceTabs,
  });
  // The past memo keyed on the tabs array identity. An ancestor rebuilding the
  // same-number group replaced the identity, so "refresh changed" triggered
  // the effect again, running another setState round and then the next render
  // — a new loop, each pass issuing RPCs and giving the gate/emptiness a
  // chance to flash. Here the signature is value-based, kept consistent with
  // useGlobalTaskList.
  const localWorkspaceScopeSignature = JSON.stringify(
    localWorkspaceTabs
      .map(
        (tab) =>
          [
            buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity),
            tab.workspacePath,
            tab.workspaceIdentity ?? null,
            tab.workspacePurpose ?? null,
          ] as const,
      )
      .sort(
        (
          [leftKey, leftPath, leftIdentity, leftPurpose],
          [rightKey, rightPath, rightIdentity, rightPurpose],
        ) =>
          // Level tie-break: ordering by workspaceKey alone would compare two
          // tabs with different purpose as 0, and stable sort would keep entry
          // order — reordering tabs in the group would change the signature
          // and trigger a surplus refresh.
          String(leftKey).localeCompare(String(rightKey)) ||
          String(leftPath).localeCompare(String(rightPath)) ||
          String(leftIdentity ?? "").localeCompare(String(rightIdentity ?? "")) ||
          String(leftPurpose ?? "").localeCompare(String(rightPurpose ?? "")),
      ),
  );
  const scopes = useMemo(
    () => buildWorkspaceScopes(localWorkspaceTabs),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- The value signature equal value is reuse, avoiding the father-class number change identity to trigger the renewal ring.
    [localWorkspaceScopeSignature],
  );
  const sessionsIndexScopes = useMemo(
    () =>
      scopes.map((scope) => ({
        workspacePath: scope.workspacePath,
        ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
      })),
    [scopes],
  );
  const [view, setView] = useState<OrvletGroupedTaskView>(
    () => readCachedGroupedView(localWorkspaceScopeSignature) ?? { nodes: [] },
  );
  const viewRef = useRef(view);
  viewRef.current = view;
  const [loading, setLoading] = useState(false);
  const [remoteDataInitialized, setRemoteDataInitialized] = useState(
    () => readCachedGroupedView(localWorkspaceScopeSignature) !== undefined,
  );
  const [saving, setSaving] = useState(false);
  const requestIdRef = useRef(0);
  const taskListVersionSignature = useOrvletSessionStore((state) =>
    JSON.stringify(
      params.workspaceTabs.map((tab) => {
        const workspaceKey = buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity);
        const workspaceState = selectWorkspaceOrvletState(
          state,
          tab.workspacePath,
          tab.workspaceIdentity,
        );
        return [workspaceKey, workspaceState.taskListVersion] as const;
      }),
    ),
  );
  const controllerTaskFacts = useGlobalTaskList({
    kind: "active",
    workspaceTabs: localWorkspaceTabs,
    sortBy: "updated",
    searchQuery: "",
    expanded: true,
    collapsedLimit: 1,
  });
  const sessionsIndexItems = controllerTaskFacts.items;
  // The cache life is considered to be initiated: after recharge Controller The list will reintroduce loading, If you don’t lock it together
  // From the cache plant, the first branch will still shut down.
  const initializedLatchRef = useRef(
    readCachedGroupedView(localWorkspaceScopeSignature) !== undefined,
  );
  const initialized = isGroupedTaskViewInitialized({
    remoteDataInitialized,
    hydratingEndpointKeys: controllerTaskFacts.loading ? ["window-controller"] : [],
    previouslyInitialized: initializedLatchRef.current,
  });
  // Rendering period of writing ref Conditions (forbidden to transfer the photo to non-single state): ref It is a single lock ( false→true, Never to fall back,
  // And the new value is entirely driven by this rendering input. React 18 concurrent The rendering that is thrown below will also perform this award,
  // But for single-configured locks, ”pre-position” is equal to ”pre-ready”, it will only allow the door block to open earlier, and will not produce a mistake.
  // Anything replaceable / dependent on submission order would be lost or
  // unrecoverable if written here — this state must be set in an effect.
  initializedLatchRef.current = initialized;
  const sessionsIndexItemsRef = useRef(sessionsIndexItems);
  sessionsIndexItemsRef.current = sessionsIndexItems;
  // pin/archive ownership version: mutation after bump, grouped The view (not pinned non- archived)with authority re-filter.
  const membershipVersion = useTaskListMembershipVersion();
  const optimisticTaskOverlayByWorkspaceKey = useWorkspaceTaskOptimisticOverlayByWorkspaceKey(
    params.workspaceTabs,
  );
  const clearPromotedGroupedDraftTask = useOrvletSessionStore(
    (state) => state.clearPromotedGroupedDraftTask,
  );
  const visibleMissingTaskKeysRef = useRef<Set<string>>(new Set());
  const promotedGroupPersistenceRef = useRef<Set<string>>(new Set());
  const displayedViewRef = useRef<OrvletGroupedTaskView>({ nodes: [] });
  const displayedView = useMemo(() => {
    const optimisticOverlays = [...optimisticTaskOverlayByWorkspaceKey.values()];
    const visibleMissingTaskKeys = reconcileGroupedOptimisticTaskKeys({
      view,
      optimisticOverlays,
      previousVisibleMissingTaskKeys: visibleMissingTaskKeysRef.current,
    });
    visibleMissingTaskKeysRef.current = visibleMissingTaskKeys;
    // overlay The task in operation optimistic meta It will circumvent view the stabilization of the nodes,
    // Every time they produce new group/task Node objects, allowing the whole list of the side bar to render and weight the virtual machine.
    // Showing the view again and again stabilizes the same set of nodes, while the equal price remains unchanged.
    const nextDisplayedView = stabilizeGroupedView(
      displayedViewRef.current,
      mergeGroupedTaskViewWithOptimistic({
        view,
        optimisticOverlays,
        visibleMissingTaskKeys,
      }),
    );
    displayedViewRef.current = nextDisplayedView;
    return nextDisplayedView;
  }, [optimisticTaskOverlayByWorkspaceKey, view]);

  // Difference is updated: grouped structure (The group/The order) and membership (pin/archive/unread)Not to follow
  // sessions-index The content ( title/status)Changes in the “ membershipVersion + The structural version + scope Signature »
  // Cache, the content is triggered refresh Just make memory join, not to RPC. The group mutation The path is clearly failed.
  const [remoteDataLoader] = useState(
    () =>
      new GroupedRemoteDataSingleFlight<{
        structure: OrvletGroupedTaskViewStructure;
        membership: Awaited<ReturnType<typeof fetchTaskListMembershipSets>>;
      }>(),
  );
  const invalidateRemoteData = useCallback(() => {
    remoteDataLoader.invalidate();
  }, [remoteDataLoader]);

  const refresh = useCallback(async () => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    // loading Explain only ”No authority nodes yet on the first screen.” the task is running once every output tool The result will be
    // Starting a round of background refresh, If unconditionally placed here, the empty document and the front screen door prohibition will flash along with it.
    if (viewRef.current.nodes.length === 0) {
      setLoading(true);
    }
    try {
      // tasks-index At the same time, permanent task line and group structure; sessions-index only enrich activity/detail.
      // grouped The side bar must follow the current opening workspace scope,
      // not communicated includeAllWorkspaces, Avoid other workspace The group is mixed.
      const remoteDataKey = [
        membershipVersion,
        taskListVersionSignature,
        scopes
          .map((scope) => buildTaskWorkspaceKey(scope.workspacePath, scope.workspaceIdentity))
          .join("|"),
      ].join("::");
      const remoteData = await remoteDataLoader.load(remoteDataKey, async () => {
        const [structureResult, membershipResult] = await Promise.all([
          services.orvletTaskService.listGroupedTaskViewStructure({
            workspaceScopes: scopes,
          }),
          fetchTaskListMembershipSets({
            service: services.orvletTaskService,
            scopes: sessionsIndexScopes,
          }),
        ]);
        return {
          structure: structureResult,
          membership: membershipResult,
        };
      });
      if (
        requestIdRef.current === requestId &&
        remoteDataLoader.isCurrent(remoteDataKey, remoteData)
      ) {
        const { structure, membership } = remoteData;
        // Keep row chips in step with the Collections view without a second fetch.
        useTaskCollectionStore.getState().replaceFromStructure(structure);
        const nextView = buildGroupedTaskViewFromSessions({
          structure,
          taskIndexItems: membership.taskIndexItems,
          sessions: sessionsIndexItemsRef.current,
          pinnedIds: membership.pinnedIds,
          archivedIds: membership.archivedIds,
          deletedIds: membership.deletedIds,
        });
        // Repeat the old view when the content is unchanged/The old point of reference, setState Direct citation bail, Avoid the entire list of ineffective rendering.
        // using viewRef Read current view instead of on updater There are side effects: StrictMode will be repeated updater.
        const stabilizedView = stabilizeGroupedView(viewRef.current, nextView);
        writeCachedGroupedView(localWorkspaceScopeSignature, stabilizedView);
        setView(stabilizedView);
      }
    } catch (error) {
      // the same remote Promise may be repeatedly refresh Shared; only recorded one failure by the latest request, avoiding the error path
      // Re-create the log storm. old requests are still entering finally, Not to close the new generation loading.
      if (requestIdRef.current === requestId) {
        logger.error("[useGroupedTaskView] loaded grouped task The view failed", error);
      }
    } finally {
      if (requestIdRef.current === requestId) {
        setLoading(false);
        // The first request, whether success or failure, ends the initial prohibition; failure is recorded by the log and enters the empty,
        // Avoid permanent loading. followed refresh Keep the lists already and no longer return to the first load mode.
        setRemoteDataInitialized(true);
      }
    }
  }, [
    localWorkspaceScopeSignature,
    membershipVersion,
    remoteDataLoader,
    scopes,
    sessionsIndexScopes,
    services.orvletTaskService,
    taskListVersionSignature,
  ]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    const authoritativeTaskKeys = collectGroupedViewTaskKeys(view);
    const promotedGroupTasks: OrvletTaskMeta[] = [];
    const settledRootTasks: OrvletTaskMeta[] = [];
    for (const overlay of optimisticTaskOverlayByWorkspaceKey.values()) {
      for (const [taskId, promotedDraft] of Object.entries(
        overlay.promotedGroupedDraftTaskByTaskId ?? {},
      )) {
        const key = buildTaskEntityKey({
          taskId,
          workspacePath: promotedDraft.workspacePath,
          workspaceIdentity: promotedDraft.workspaceIdentity,
        });
        const task = findTaskInGroupedView(displayedView, key);
        if (promotedDraft?.placement.type === "top") {
          const firstNode = view.nodes[0];
          if (task && firstNode?.type === "task" && buildTaskEntityKey(firstNode.task) === key) {
            settledRootTasks.push(task);
          }
        } else if (
          task &&
          (authoritativeTaskKeys.has(key) || visibleMissingTaskKeysRef.current.has(key)) &&
          !isTaskFirstInGroup(view, key, promotedDraft.placement.groupId)
        ) {
          promotedGroupTasks.push(task);
        }
      }
    }
    for (const task of settledRootTasks) {
      clearPromotedGroupedDraftTask(task.workspacePath, task.taskId, task.workspaceIdentity);
    }
    if (promotedGroupTasks.length === 0) {
      return;
    }
    const signature = promotedGroupTasks.map(buildTaskEntityKey).sort().join("|");
    if (promotedGroupPersistenceRef.current.has(signature)) {
      return;
    }
    promotedGroupPersistenceRef.current.add(signature);
    // group within New task The past is only optimistic view The location of the draft, SQLite still under root
    // The new task is set up, and the task will fall down after the update group. task has entered optimistic index Then the same show
    // view as a complete order of the business, to membership The first order in the group.
    void services.orvletTaskService
      .applyGroupedTaskViewOrder(viewToOrderInput({ view: displayedView }))
      .then(() => {
        invalidateRemoteData();
        return refreshRef.current().then(() => {
          for (const task of promotedGroupTasks) {
            clearPromotedGroupedDraftTask(task.workspacePath, task.taskId, task.workspaceIdentity);
          }
        });
      })
      .catch((error) => {
        promotedGroupPersistenceRef.current.delete(signature);
        logger.error("[useGroupedTaskView] save grouped Proposal to increase position failure", error);
      });
  }, [
    clearPromotedGroupedDraftTask,
    displayedView,
    invalidateRemoteData,
    optimisticTaskOverlayByWorkspaceKey,
    services.orvletTaskService,
    view,
  ]);

  useEffect(() => {
    const disposables = scopes.map((scope) =>
      services.orvletTaskService.onDynamicWorkspaceEvent(scope)((event) => {
        if (event.type !== "workspace_task_list_changed" || event.reason !== "task_created") {
          return;
        }
        // sessions-index You may see it earlier SQLite grouped sort_order to write.
        // task_created It is the first order of the border that has been submitted, must be thrown away from the old structure cache and refetch;
        // Otherwise, the operation will be supplemented by the defective node to the end, only after re-establishment cache is restored.
        invalidateRemoteData();
        void refreshRef.current();
      }),
    );
    return () => disposables.forEach((disposable) => disposable.dispose());
  }, [invalidateRemoteData, scopes, services.orvletTaskService]);

  // The only automatic upgrade entrance. refresh Identity is included membership/structure/scope The version,
  // sessions-index Changes in content trigger memory join; avoid mount effect and index effect The Prime Minister has repeatedly begun a request.
  useEffect(() => {
    void refresh();
  }, [refresh, sessionsIndexItems]);

  const createGroup = useCallback(async (): Promise<OrvletTaskGroup> => {
    setSaving(true);
    try {
      const group = await services.orvletTaskService.createTaskGroup();
      // New group of SQLite The order is up, but wait for the break refresh It will be used for a short period of time with the old tree
      // Fall to the end of the disorder nod; first on the same sort_order The word is optimistic, refresh Again to SQLite and to compare.
      setView((current) => prependTaskGroupToView(current, group));
      // The structure of the group has changed and the remote data cache has failed to be rebuilt ( membershipVersion bump Maybe later than local refresh).
      invalidateRemoteData();
      await refresh();
      return group;
    } catch (error) {
      logger.error("[useGroupedTaskView] create task group failed", error);
      throw error;
    } finally {
      setSaving(false);
    }
  }, [invalidateRemoteData, refresh, services.orvletTaskService]);

  const renameGroup = useCallback(
    async (groupId: string, title: string) => {
      const previousView = view;
      const groupNode = view.nodes.find(
        (node) => node.type === "group" && node.group.id === groupId,
      );
      const nextTitle = title.trim() || (groupNode?.type === "group" ? groupNode.group.title : "");
      if (!groupNode || groupNode.type !== "group" || groupNode.group.title === nextTitle) {
        return;
      }

      const optimisticView: OrvletGroupedTaskView = {
        nodes: view.nodes.map((node) =>
          node.type === "group" && node.group.id === groupId
            ? {
                ...node,
                group: {
                  ...node.group,
                  title: nextTitle,
                  updatedAt: Date.now(),
                },
              }
            : node,
        ),
      };
      setView(optimisticView);
      setSaving(true);
      try {
        const renamedGroup = await services.orvletTaskService.renameTaskGroup({
          groupId,
          title: nextTitle,
          workspaceScopes: collectViewWorkspaceScopes(optimisticView),
        });
        invalidateRemoteData();
        setView({
          nodes: optimisticView.nodes.map((node) =>
            node.type === "group" && node.group.id === groupId
              ? { ...node, group: renamedGroup }
              : node,
          ),
        });
      } catch (error) {
        setView(previousView);
        logger.error("[useGroupedTaskView] The name task group failed", error);
        throw error;
      } finally {
        setSaving(false);
      }
    },
    [invalidateRemoteData, scopes, services.orvletTaskService, view],
  );

  const updateGroupColor = useCallback(
    async (groupId: string, color: OrvletTaskGroupColor) => {
      const previousView = view;
      const groupNode = view.nodes.find(
        (node) => node.type === "group" && node.group.id === groupId,
      );
      if (!groupNode || groupNode.type !== "group" || groupNode.group.color === color) {
        return;
      }

      const optimisticView: OrvletGroupedTaskView = {
        nodes: view.nodes.map((node) =>
          node.type === "group" && node.group.id === groupId
            ? {
                ...node,
                group: {
                  ...node.group,
                  color,
                  updatedAt: Date.now(),
                },
              }
            : node,
        ),
      };
      setView(optimisticView);
      setSaving(true);
      try {
        const updatedGroup = await services.orvletTaskService.updateTaskGroupColor({
          groupId,
          color,
          workspaceScopes: collectViewWorkspaceScopes(optimisticView),
        });
        invalidateRemoteData();
        setView({
          nodes: optimisticView.nodes.map((node) =>
            node.type === "group" && node.group.id === groupId
              ? { ...node, group: updatedGroup }
              : node,
          ),
        });
      } catch (error) {
        setView(previousView);
        logger.error("[useGroupedTaskView] update task group Colour Failure", error);
        throw error;
      } finally {
        setSaving(false);
      }
    },
    [invalidateRemoteData, scopes, services.orvletTaskService, view],
  );

  const applyOrder = useCallback(
    async (nextView: OrvletGroupedTaskView) => {
      const previousView = view;
      setView(nextView);
      setSaving(true);
      try {
        // apply The view of the package remains tasks Table of join (old data sources) no longer trusted;
        // Successful development after the structure + sessions-index"The rebuilding ( refresh).
        await services.orvletTaskService.applyGroupedTaskViewOrder(
          viewToOrderInput({
            view: nextView,
          }),
        );
        invalidateRemoteData();
        await refreshRef.current();
      } catch (error) {
        // grouped When the view is written in failure, turn back to the local optimistic view, and then trigger a upgrade to sqlite The source of truth.
        setView(previousView);
        void refresh();
        logger.error("[useGroupedTaskView] save grouped task Order failure", error);
        throw error;
      } finally {
        setSaving(false);
      }
    },
    [invalidateRemoteData, refresh, services.orvletTaskService, view],
  );

  const ungroupGroup = useCallback(
    async (groupId: string) => {
      const groupNode = view.nodes.find(
        (node) => node.type === "group" && node.group.id === groupId,
      );
      if (!groupNode || groupNode.type !== "group") {
        return;
      }
      const nextView: OrvletGroupedTaskView = {
        nodes: view.nodes.flatMap((node) =>
          node.type === "group" && node.group.id === groupId
            ? node.tasks.map((task) => ({ type: "task" as const, task }))
            : [node],
        ),
      };

      setSaving(true);
      try {
        await applyOrder(nextView);
        await services.orvletTaskService.deleteTaskGroup({
          groupId,
          workspaceScopes: collectViewWorkspaceScopes(nextView),
        });
        invalidateRemoteData();
        await refresh();
        // specs/sidebar-organization.md, "Undo": recreate it with the same title, color and members.
        offerCollectionRemovalUndo({
          collection: {
            title: groupNode.group.title,
            color: groupNode.group.color,
            members: groupNode.tasks.map((task) => ({
              taskId: task.taskId,
              workspacePath: task.workspacePath,
              ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
            })),
          },
          taskService: services.orvletTaskService,
          intl,
          onRestored: () => {
            invalidateRemoteData();
            bumpTaskListMembershipVersion();
            void refreshRef.current();
          },
        });
      } catch (error) {
        logger.error("[useGroupedTaskView] cancel task group Group Failure", error);
        throw error;
      } finally {
        setSaving(false);
      }
    },
    [applyOrder, intl, invalidateRemoteData, refresh, scopes, services.orvletTaskService, view],
  );

  return {
    view: displayedView,
    setView,
    loading,
    initialized,
    saving,
    refresh,
    createGroup,
    renameGroup,
    updateGroupColor,
    ungroupGroup,
    applyOrder,
  };
}
