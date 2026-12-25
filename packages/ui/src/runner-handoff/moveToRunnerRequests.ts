// "Move to runner…" requests (specs/cloud-runner-sessions.md, "Desktop: Move to runner"). Task menus
// ask; the window's MoveToRunnerDialogHost owns the dialog and the move. A window event keeps the menus
// free of any reference to the host; the host registers itself so menus offer the entry only where a
// desktop window can open SSH remote workspaces.
import { useSyncExternalStore } from "react";

export interface MoveTaskToRunnerRequest {
  taskId: string;
  title?: string;
  /** The local project of the task; remote tasks are never moved. */
  workspacePath: string;
}

const MOVE_TO_RUNNER_EVENT = "orvlet:move-task-to-runner-request";

let hostCount = 0;
const availabilityListeners = new Set<() => void>();

function notifyAvailability(): void {
  for (const listener of availabilityListeners) listener();
}

/** Returns false when no host handled the request. */
export function requestMoveTaskToRunner(request: MoveTaskToRunnerRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(MOVE_TO_RUNNER_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Registers the window's host; menus offer "Move to runner…" while one is registered. */
export function addMoveTaskToRunnerHost(
  listener: (request: MoveTaskToRunnerRequest) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>)
      .detail as Partial<MoveTaskToRunnerRequest> | null;
    if (!detail || typeof detail.taskId !== "string" || !detail.taskId.trim()) return;
    if (typeof detail.workspacePath !== "string" || !detail.workspacePath.trim()) return;
    if (event.defaultPrevented) return;
    event.preventDefault();
    listener({
      taskId: detail.taskId,
      workspacePath: detail.workspacePath,
      ...(typeof detail.title === "string" && detail.title.trim() ? { title: detail.title } : {}),
    });
  };
  window.addEventListener(MOVE_TO_RUNNER_EVENT, handler);
  hostCount += 1;
  notifyAvailability();
  return () => {
    window.removeEventListener(MOVE_TO_RUNNER_EVENT, handler);
    hostCount -= 1;
    notifyAvailability();
  };
}

function subscribe(listener: () => void): () => void {
  availabilityListeners.add(listener);
  return () => availabilityListeners.delete(listener);
}

export function isMoveTaskToRunnerAvailable(): boolean {
  return hostCount > 0;
}

/** Whether this window can move a task to a runner (a host is mounted). */
export function useMoveTaskToRunnerAvailable(): boolean {
  return useSyncExternalStore(subscribe, isMoveTaskToRunnerAvailable, () => false);
}

// "Move back to this Mac" (specs/task-host-move.md, "Desktop"): the runner task's menu asks; the
// window's MoveTaskBackDialogHost owns the dialog and the move back. The request carries the task's
// own routing (workspace identity and remote session id); a path alone never selects a runner task.
// Menus offer it while the window's Move to runner host is mounted (both are mounted together).
export interface MoveTaskBackRequest {
  taskId: string;
  title?: string;
  workspacePath: string;
  workspaceIdentity: string;
  remoteSessionId: string;
}

const MOVE_TASK_BACK_EVENT = "orvlet:move-task-back-request";

/** Returns false when no host handled the request. */
export function requestMoveTaskBack(request: MoveTaskBackRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(MOVE_TASK_BACK_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** Registers the window's move-back host while mounted. */
export function addMoveTaskBackHost(
  listener: (request: MoveTaskBackRequest) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<MoveTaskBackRequest> | null;
    if (!detail || event.defaultPrevented) return;
    if (
      !nonEmpty(detail.taskId) ||
      !nonEmpty(detail.workspacePath) ||
      !nonEmpty(detail.workspaceIdentity) ||
      !nonEmpty(detail.remoteSessionId)
    )
      return;
    event.preventDefault();
    listener({
      taskId: detail.taskId,
      workspacePath: detail.workspacePath,
      workspaceIdentity: detail.workspaceIdentity.trim(),
      remoteSessionId: detail.remoteSessionId.trim(),
      ...(nonEmpty(detail.title) ? { title: detail.title } : {}),
    });
  };
  window.addEventListener(MOVE_TASK_BACK_EVENT, handler);
  return () => window.removeEventListener(MOVE_TASK_BACK_EVENT, handler);
}
