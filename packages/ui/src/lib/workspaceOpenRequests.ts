/**
 * Renderer-local requests to open a folder as a project (specs/repository-clone-and-discovery.md).
 * Dialogs anywhere in the window ask; Root handles them through the same path as Open folder.
 */
type Listener = (path: string) => void;

const listeners = new Set<Listener>();

export function requestOpenWorkspacePath(path: string): boolean {
  if (listeners.size === 0) return false;
  for (const listener of listeners) listener(path);
  return true;
}

export function subscribeWorkspaceOpenRequests(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
