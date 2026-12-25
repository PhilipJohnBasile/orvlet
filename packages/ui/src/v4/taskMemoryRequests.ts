/**
 * Per-task memory switch (specs/instruction-controls.md). The session pane that shows a task owns
 * the v4 dispatch and publishes the task's `config.taskMemory`; the header's task menu reads it
 * here and asks the pane through a window event, so the menu needs no reference to a pane.
 */
import { create } from "zustand";

interface TaskMemoryStateStore {
  byTaskKey: Record<string, { enabled: boolean }>;
  /** Runtime-derived projection lease; disposing one pane preserves other panes. */
  attach: (target: TaskMemoryTarget, state: { enabled: boolean }) => () => void;
}

export interface TaskMemoryTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

export function taskMemoryKey(target: TaskMemoryTarget): string {
  return JSON.stringify([target.workspaceIdentity?.trim() || target.workspacePath, target.taskId]);
}

export const useTaskMemoryStateStore = create<TaskMemoryStateStore>((set) => {
  const owners = new Map<string, Set<symbol>>();
  return {
    byTaskKey: {},
    attach: (target, state) => {
      const key = taskMemoryKey(target);
      const owner = Symbol("task-memory-pane");
      const leases = owners.get(key) ?? new Set<symbol>();
      leases.add(owner);
      owners.set(key, leases);
      set((current) =>
        current.byTaskKey[key]?.enabled === state.enabled
          ? current
          : {
              byTaskKey: { ...current.byTaskKey, [key]: { enabled: state.enabled } },
            },
      );
      return () => {
        if (!leases.delete(owner) || leases.size > 0) return;
        owners.delete(key);
        set((current) => {
          const byTaskKey = { ...current.byTaskKey };
          delete byTaskKey[key];
          return { byTaskKey };
        });
      };
    },
  };
});

const TASK_MEMORY_EVENT = "orvlet:task-memory";

interface TaskMemoryRequest extends TaskMemoryTarget {
  enabled: boolean;
}

/** Returns false when no pane handled the request (the task is not open). */
export function requestSetTaskMemory(request: TaskMemoryRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(TASK_MEMORY_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addTaskMemoryListener(
  target: TaskMemoryTarget,
  listener: (enabled: boolean) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<TaskMemoryRequest> | null;
    if (
      !detail ||
      typeof detail.taskId !== "string" ||
      typeof detail.workspacePath !== "string" ||
      (detail.workspaceIdentity !== undefined && typeof detail.workspaceIdentity !== "string") ||
      typeof detail.enabled !== "boolean" ||
      taskMemoryKey(detail as TaskMemoryTarget) !== taskMemoryKey(target)
    )
      return;
    // One pane answers; split panes showing the same task do not dispatch twice.
    if (event.defaultPrevented) return;
    event.preventDefault();
    listener(detail.enabled);
  };
  window.addEventListener(TASK_MEMORY_EVENT, handler);
  return () => window.removeEventListener(TASK_MEMORY_EVENT, handler);
}
