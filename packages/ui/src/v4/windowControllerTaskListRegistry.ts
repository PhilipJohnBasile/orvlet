import type {
  IWindowControllerService,
  WindowHostControllerFrame,
  WindowHostControllerTaskListResult,
  OrvletTaskListQuery,
} from "@orvlet/services";
import {
  CONTROLLER_TASKS_INDEX_TOPIC,
  CONTROLLER_WORKSPACES_TOPIC,
  isWindowHostControllerFrameGap,
  matchesTaskListMembershipKind,
  type WindowHostControllerCursor,
  type WindowHostControllerTaskFrame,
  type WindowHostControllerTaskRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";

export interface WindowControllerTaskListRegistry {
  subscribe(listener: () => void): () => void;
  getRevision(): number;
  list(
    queryKey: string,
    version: WindowControllerTaskListVersion,
    query: OrvletTaskListQuery,
  ): Promise<WindowHostControllerTaskListResult>;
  /**
   * The row the tasks index reported for a task, matched by workspace identity
   * (`workspaceIdentity?.trim() || workspacePath`) and task id; undefined while unsubscribed or unknown.
   */
  findTask(target: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): WindowHostControllerTaskRow | undefined;
  /**
   * Where a task lives, by task id alone: from the tasks index rows and the task lists this registry
   * answered (the sidebar's Timeline and "No project" sections). For notification clicks, which
   * carry only the task id. Undefined when unknown or when two workspaces hold the same id.
   */
  findTaskAddress(taskId: string): TaskListTaskAddress | undefined;
}

/** A task's workspace as the controller reports it. */
export interface TaskListTaskAddress {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface WindowControllerTaskListVersion {
  controllerRevision: number;
  taskListVersionSignature: string;
  /** Only allows the cache to follow before a remote session connection change fails; it does not participate in workspace identity. */
  workspaceSourceGenerationSignature?: string;
  manualRefreshSerial?: number;
}

const registries = new WeakMap<object, WindowControllerTaskListRegistry>();
/**
 * The registries whose task lists are subscribed now. A registry joins when its first list hook
 * subscribes and leaves (with its entries) when the last one unsubscribes, so a disposed or
 * replaced controller's registry is not kept alive here.
 */
const liveRegistries = new Set<WindowControllerTaskListRegistry>();
/** Listed tasks kept per registry for lookups by id (oldest dropped first). */
export const MAX_LISTED_TASKS = 2_000;

/** The subscribed registries of this renderer, for lookups without a controller (notification clicks). */
export function listWindowControllerTaskListRegistries(): WindowControllerTaskListRegistry[] {
  return [...liveRegistries];
}

function taskAddressKey(address: WindowHostControllerTaskRow["address"]): string {
  return JSON.stringify([
    address.remoteSessionId ?? "local",
    address.workspaceIdentity?.trim() || address.workspacePath,
    address.taskId,
  ]);
}

function queryContainsWorkspace(
  query: OrvletTaskListQuery,
  address: WindowHostControllerTaskRow["address"],
): boolean {
  const workspaceKey = address.workspaceIdentity?.trim() || address.workspacePath;
  return query.workspaceScopes.some(
    (scope) => (scope.workspaceIdentity?.trim() || scope.workspacePath) === workspaceKey,
  );
}

function cacheVersionKey(version: WindowControllerTaskListVersion): string {
  // The controller frame is only responsible for triggering hooks to re-read; whether a specific query failed is determined by delta scope/membership.
  // If the whole controllerRevision Put in the cache key, a timeline live delta They will still give pinned/archived
  // All of miss, Reproducing each frame many wheels Host RPC. legacy/manual The version continues to retain compulsory language update.
  return JSON.stringify({
    taskListVersionSignature: version.taskListVersionSignature,
    workspaceSourceGenerationSignature: version.workspaceSourceGenerationSignature,
    manualRefreshSerial: version.manualRefreshSerial,
  });
}

/** a Controller proxy Compatible with a shared observer; all lists hook Only consume it revision. */
export function getWindowControllerTaskListRegistry(
  controller: IWindowControllerService,
): WindowControllerTaskListRegistry {
  const key = controller as object;
  const existing = registries.get(key);
  if (existing) return existing;

  const listeners = new Set<() => void>();
  const cursors = new Map<string, WindowHostControllerCursor>();
  const subscriptionIds = new Set<string>();
  const queryCache = new Map<
    string,
    {
      versionKey: string;
      promise: Promise<WindowHostControllerTaskListResult>;
      query: OrvletTaskListQuery;
    }
  >();
  const taskRows = new Map<string, WindowHostControllerTaskRow>();
  /** Tasks the answered task lists contained, keyed like task rows (remote session, workspace, id). */
  const listedTasks = new Map<string, TaskListTaskAddress>();
  const rememberListed = (address: TaskListTaskAddress): void => {
    const listedKey = taskAddressKey(address);
    listedTasks.delete(listedKey);
    listedTasks.set(listedKey, address);
    while (listedTasks.size > MAX_LISTED_TASKS) {
      const oldest = listedTasks.keys().next().value;
      if (oldest === undefined) break;
      listedTasks.delete(oldest);
    }
  };
  let revision = 0;
  let started = false;
  let generation = 0;
  let notificationScheduled = false;
  let frameDisposable: { dispose(): void } | null = null;

  const notifyOnce = (): void => {
    if (notificationScheduled) return;
    notificationScheduled = true;
    queueMicrotask(() => {
      notificationScheduled = false;
      if (!started) return;
      revision += 1;
      for (const listener of listeners) listener();
    });
  };

  const stop = (): void => {
    if (!started) return;
    started = false;
    liveRegistries.delete(registry);
    listedTasks.clear();
    generation += 1;
    frameDisposable?.dispose();
    frameDisposable = null;
    cursors.clear();
    queryCache.clear();
    taskRows.clear();
    const ids = Array.from(subscriptionIds);
    subscriptionIds.clear();
    for (const subscriptionId of ids) {
      void controller.unsubscribeControllerV4({ subscriptionId }).catch(() => {});
    }
  };

  const start = (): void => {
    if (started) return;
    started = true;
    liveRegistries.add(registry);
    const startGeneration = ++generation;
    frameDisposable = controller.onDynamicControllerFrame()((frame: WindowHostControllerFrame) => {
      if (!started || generation !== startGeneration) return;
      const cursor = cursors.get(frame.subscriptionId);
      if (
        cursor &&
        frame.payload.kind !== "snapshot" &&
        isWindowHostControllerFrameGap(cursor, frame)
      ) {
        void controller
          .resyncControllerV4({
            subscriptionId: frame.subscriptionId,
            base: { logEpoch: cursor.logEpoch, seq: cursor.seq },
            forceSnapshot: true,
          })
          .catch((error) =>
            logger.warn("[windowControllerTaskListRegistry] Controller gap resync failed", error),
          );
        return;
      }
      cursors.set(frame.subscriptionId, {
        subscriptionId: frame.subscriptionId,
        logEpoch: frame.logEpoch,
        seq: frame.toSeq,
      });
      if (frame.topic === CONTROLLER_WORKSPACES_TOPIC) {
        // workspace facts Not appearing now task list result; source The upward line/Removal will be made tasks-index delta.
        return;
      }
      const taskFrame = frame as WindowHostControllerTaskFrame;
      if (taskFrame.payload.kind === "snapshot") {
        taskRows.clear();
        for (const row of taskFrame.payload.snapshot.tasks) {
          taskRows.set(taskAddressKey(row.address), row);
        }
        queryCache.clear();
      } else {
        for (const delta of taskFrame.payload.deltas) {
          const address = delta.op === "task.upserted" ? delta.task.address : delta.address;
          const key = taskAddressKey(address);
          const previous = taskRows.get(key);
          const next = delta.op === "task.upserted" ? delta.task : undefined;
          if (next) taskRows.set(key, next);
          else taskRows.delete(key);

          for (const [queryKey, cached] of queryCache) {
            const touchesWorkspace = queryContainsWorkspace(cached.query, address);
            if (!touchesWorkspace) continue;
            // previously arbitrary task delta All of clear All of query. Clearly control the old row The time,
            // Before the change membership Exact failure; lack of old row It cannot be excluded, it belongs to others kind,
            // So for the present workspace Conservation failure, avoidance timeline/active Leave the old item.
            if (
              !previous ||
              matchesTaskListMembershipKind(previous.membership, cached.query.kind) ||
              (next && matchesTaskListMembershipKind(next.membership, cached.query.kind))
            ) {
              queryCache.delete(queryKey);
            }
          }
        }
      }
      // the same JavaScript Continuity during the cycle task frame Combined into one renderer revision.
      notifyOnce();
    });
    void Promise.all(
      [CONTROLLER_WORKSPACES_TOPIC, CONTROLLER_TASKS_INDEX_TOPIC].map(async (topic) => {
        const result = await controller.subscribeControllerV4({
          topic,
          visibility: "foreground",
        });
        if (!started || generation !== startGeneration) {
          await controller.unsubscribeControllerV4({
            subscriptionId: result.ack.subscriptionId,
          });
          return;
        }
        subscriptionIds.add(result.ack.subscriptionId);
      }),
    ).catch((error) =>
      logger.warn("[windowControllerTaskListRegistry] Controller subscribe failed", error),
    );
  };

  const registry: WindowControllerTaskListRegistry = {
    subscribe(listener) {
      listeners.add(listener);
      start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    getRevision() {
      return revision;
    },
    findTask(target) {
      const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
      for (const row of taskRows.values()) {
        if (
          row.address.taskId === target.taskId &&
          (row.address.workspaceIdentity?.trim() || row.address.workspacePath) === workspaceKey
        ) {
          return row;
        }
      }
      return undefined;
    },
    findTaskAddress(taskId) {
      const matches = new Map<string, TaskListTaskAddress>();
      for (const row of taskRows.values()) {
        if (row.address.taskId === taskId) matches.set(taskAddressKey(row.address), { ...row.address });
      }
      for (const [listedKey, address] of listedTasks) {
        if (address.taskId === taskId && !matches.has(listedKey)) matches.set(listedKey, address);
      }
      // The same id in two workspaces: never guess which one a notification meant.
      return matches.size === 1 ? [...matches.values()][0] : undefined;
    },
    list(queryKey, version, query) {
      const versionKey = cacheVersionKey(version);
      const cached = queryCache.get(queryKey);
      if (cached?.versionKey === versionKey) return cached.promise;
      const promise = controller.listTaskList(query);
      const listGeneration = generation;
      void promise
        .then((result) => {
          // An answer that arrives after the registry stopped (or restarted) is not remembered.
          if (!started || listGeneration !== generation) return;
          for (const item of result.items) {
            rememberListed({
              taskId: item.taskId,
              workspacePath: item.workspacePath,
              ...(item.workspaceIdentity?.trim() ? { workspaceIdentity: item.workspaceIdentity } : {}),
              ...(item.remoteSessionId ? { remoteSessionId: item.remoteSessionId } : {}),
            });
          }
        })
        .catch(() => undefined);
      const entry = { versionKey, promise, query };
      queryCache.set(queryKey, entry);
      void promise.catch(() => {
        if (queryCache.get(queryKey) === entry) queryCache.delete(queryKey);
      });
      return promise;
    },
  };
  registries.set(key, registry);
  return registry;
}
