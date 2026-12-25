/**
 * "Open checkpoints" requests (specs/checkpoints.md). The shortcut and the command palette ask; the
 * session pane that shows the task owns the dialog and answers. A window event keeps callers free of
 * any reference to a pane's projection store.
 */
export interface CheckpointTreeRequest {
  taskId: string;
}

const CHECKPOINT_TREE_EVENT = "orvlet:checkpoint-tree";

/** Returns false when no pane handled the request (task not open), so the caller can explain. */
export function requestCheckpointTree(request: CheckpointTreeRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(CHECKPOINT_TREE_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addCheckpointTreeListener(taskId: string, listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<CheckpointTreeRequest> | null;
    if (!detail || detail.taskId !== taskId) return;
    // One pane answers; split panes showing the same task do not open two dialogs.
    if (event.defaultPrevented) return;
    event.preventDefault();
    listener();
  };
  window.addEventListener(CHECKPOINT_TREE_EVENT, handler);
  return () => window.removeEventListener(CHECKPOINT_TREE_EVENT, handler);
}
