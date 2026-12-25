/**
 * Deliverables and gallery requests (specs/present-deliverables.md). Menus and the command palette
 * ask; the session pane showing the task owns the workspace services and answers, like
 * conversation export.
 */
export type TaskOutputsScope = "task" | "all";

export interface TaskOutputsRequest {
  taskId: string;
  scope: TaskOutputsScope;
}

const TASK_OUTPUTS_EVENT = "orvlet:task-outputs";

/** Returns false when no pane handled the request (task not open). */
export function requestTaskOutputs(request: TaskOutputsRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(TASK_OUTPUTS_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addTaskOutputsListener(
  taskId: string,
  listener: (scope: TaskOutputsScope) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<TaskOutputsRequest> | null;
    if (!detail || detail.taskId !== taskId) return;
    if (detail.scope !== "task" && detail.scope !== "all") return;
    if (event.defaultPrevented) return;
    event.preventDefault();
    listener(detail.scope);
  };
  window.addEventListener(TASK_OUTPUTS_EVENT, handler);
  return () => window.removeEventListener(TASK_OUTPUTS_EVENT, handler);
}
