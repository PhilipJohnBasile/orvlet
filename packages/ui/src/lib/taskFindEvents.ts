// Edit ▸ Find ▸ Find Next / Find Previous (specs/native-desktop-edges.md): the window command asks
// the open find bar to move, the same as its arrow buttons.
const TASK_FIND_NAVIGATE_EVENT = "orvlet:task-find-navigate";

export type TaskFindDirection = "next" | "previous";

export function dispatchTaskFindNavigate(direction: TaskFindDirection): void {
  window.dispatchEvent(new CustomEvent<TaskFindDirection>(TASK_FIND_NAVIGATE_EVENT, { detail: direction }));
}

export function onTaskFindNavigate(handler: (direction: TaskFindDirection) => void): () => void {
  const listener = (event: Event) => {
    const direction = (event as CustomEvent<unknown>).detail;
    if (direction === "next" || direction === "previous") handler(direction);
  };
  window.addEventListener(TASK_FIND_NAVIGATE_EVENT, listener);
  return () => window.removeEventListener(TASK_FIND_NAVIGATE_EVENT, listener);
}
