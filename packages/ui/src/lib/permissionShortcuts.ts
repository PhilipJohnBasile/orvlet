/**
 * Approve / Deny keyboard shortcuts (specs/keyboard-navigation.md). The shell asks; the permission panel
 * of the open task answers only when it is visible on an interactive workspace surface.
 */
export type PermissionShortcutAction = "approve" | "deny";

export interface PermissionShortcutRequest {
  taskId: string;
  action: PermissionShortcutAction;
}

const PERMISSION_SHORTCUT_EVENT = "orvlet:permission-shortcut";

/** Returns true when a visible permission panel of that task answered. */
export function requestPermissionShortcut(request: PermissionShortcutRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(PERMISSION_SHORTCUT_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addPermissionShortcutListener(
  taskId: string,
  /** Returns true when it answered; only then is the request marked handled. */
  listener: (action: PermissionShortcutAction) => boolean,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    if (event.defaultPrevented) return;
    const detail = (event as CustomEvent<unknown>).detail as Partial<PermissionShortcutRequest> | null;
    if (!detail || detail.taskId !== taskId) return;
    if (detail.action !== "approve" && detail.action !== "deny") return;
    if (listener(detail.action)) event.preventDefault();
  };
  window.addEventListener(PERMISSION_SHORTCUT_EVENT, handler);
  return () => window.removeEventListener(PERMISSION_SHORTCUT_EVENT, handler);
}
