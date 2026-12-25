import {
  MAX_RESTORED_TASK_WINDOWS,
  recoverTaskWindowDescriptors,
  type TaskWindowDescriptor,
  type TaskWindowLookupResult,
} from "@orvlet/shared";

export const taskWindowTargetKey = (
  target: Pick<TaskWindowDescriptor, "taskId" | "workspacePath">,
) => `${target.workspacePath}\0${target.taskId}`;

interface Owner {
  token: object;
  workspacePaths: ReadonlySet<string>;
}

/** Main's desired native-window presentation, never a task/session owner. */
export function createTaskWindowRestoreCoordinator(deps: {
  initial: unknown;
  persist(descriptors: TaskWindowDescriptor[]): Promise<void>;
  owner(windowId: number): Owner | null;
  lookup(
    owner: Owner,
    descriptor: TaskWindowDescriptor,
  ): Promise<TaskWindowLookupResult["status"] | TaskWindowLookupResult>;
  open(windowId: number, descriptor: TaskWindowDescriptor): boolean;
  onPersistenceError(): void;
}) {
  const desired = new Map(
    recoverTaskWindowDescriptors(deps.initial).map((item) => [taskWindowTargetKey(item), item]),
  );
  const restored = new Set<string>();
  const inFlight = new Map<string, { waitingOwners: Set<number> }>();
  let frozen = false;
  let tail = Promise.resolve();
  const enqueueSave = () => {
    const snapshot = [...desired.values()];
    tail = tail.catch(() => {}).then(() => deps.persist(snapshot));
    void tail.catch(deps.onPersistenceError);
    return tail;
  };
  async function attempt(windowId: number, key: string, descriptor: TaskWindowDescriptor) {
    if (frozen || restored.has(key)) return;
    const admitted = deps.owner(windowId);
    if (!admitted?.workspacePaths.has(descriptor.workspacePath)) return;
    const existing = inFlight.get(key);
    if (existing) {
      existing.waitingOwners.add(windowId);
      return;
    }
    const flight = { waitingOwners: new Set<number>() };
    inFlight.set(key, flight);
    try {
      const response = await deps.lookup(admitted, descriptor);
      const current = deps.owner(windowId);
      if (
        frozen ||
        desired.get(key) !== descriptor ||
        current?.token !== admitted.token ||
        !current.workspacePaths.has(descriptor.workspacePath)
      )
        return;
      const status = typeof response === "string" ? response : response.status;
      if (status === "missing") {
        desired.delete(key);
        void enqueueSave();
      } else if (status === "available") {
        const target =
          typeof response !== "string" && response.title
            ? { ...descriptor, title: response.title }
            : descriptor;
        if (deps.open(windowId, target)) restored.add(key);
      }
    } catch {
      // A failed owner/transport stays pending for a real readiness event, never a polling retry.
    } finally {
      inFlight.delete(key);
      if (desired.has(key))
        for (const waitingOwner of flight.waitingOwners)
          void attempt(waitingOwner, key, desired.get(key)!);
    }
  }
  return {
    canRemember(target: Pick<TaskWindowDescriptor, "taskId" | "workspacePath">) {
      return (
        !frozen &&
        (desired.has(taskWindowTargetKey(target)) || desired.size < MAX_RESTORED_TASK_WINDOWS)
      );
    },
    remember(descriptor: TaskWindowDescriptor) {
      if (frozen) return;
      const key = taskWindowTargetKey(descriptor);
      if (!desired.has(key) && desired.size >= MAX_RESTORED_TASK_WINDOWS) return;
      desired.set(key, descriptor);
      restored.add(key);
      void enqueueSave();
    },
    forget(target: Pick<TaskWindowDescriptor, "taskId" | "workspacePath">) {
      if (frozen) return;
      const key = taskWindowTargetKey(target);
      desired.delete(key);
      restored.delete(key);
      void enqueueSave();
    },
    suspend(target: Pick<TaskWindowDescriptor, "taskId" | "workspacePath">) {
      if (!frozen) restored.delete(taskWindowTargetKey(target));
    },
    ready(windowId: number) {
      if (frozen) return;
      for (const [key, descriptor] of desired) void attempt(windowId, key, descriptor);
    },
    /** Freeze synchronously before Host teardown; joining this promise flushes the final snapshot. */
    prepareQuit(current: TaskWindowDescriptor[]) {
      if (!frozen) {
        for (const descriptor of current) {
          const key = taskWindowTargetKey(descriptor);
          if (desired.has(key) || desired.size < MAX_RESTORED_TASK_WINDOWS)
            desired.set(key, descriptor);
        }
        frozen = true;
        void enqueueSave();
      }
      return tail;
    },
    flush: () => tail,
  };
}
