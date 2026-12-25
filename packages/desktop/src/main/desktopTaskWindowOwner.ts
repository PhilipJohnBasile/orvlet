// Task windows (specs/desktop-windows.md, section 2): which main window owns an "Open in new
// window" request. Pure, so it is unit tested without Electron.

/**
 * The main window that owns a request: the sender's own window, or the owner of the sender when
 * the sender is a task window. Pure over the injected lookups (unit tested).
 */
export function resolveTaskWindowOwnerId(
  senderWindowId: number | null,
  lookup: {
    ownerOfTaskWindow: (windowId: number) => number | null;
    isMainWindow: (windowId: number) => boolean;
  },
): number | null {
  if (senderWindowId == null) return null;
  const owner = lookup.ownerOfTaskWindow(senderWindowId);
  if (owner != null) return lookup.isMainWindow(owner) ? owner : null;
  return lookup.isMainWindow(senderWindowId) ? senderWindowId : null;
}
