// Opening a task from the notification center goes through the same handler as a system
// notification click (specs/notification-center.md): Root registers that handler here.
type OpenTaskListener = (taskId: string) => void;

const listeners = new Set<OpenTaskListener>();

export function onOpenTaskFromNotificationRequest(listener: OpenTaskListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Returns false when no window handler is registered (nothing happens then). */
export function requestOpenTaskFromNotification(taskId: string): boolean {
  if (listeners.size === 0) return false;
  for (const listener of listeners) listener(taskId);
  return true;
}
