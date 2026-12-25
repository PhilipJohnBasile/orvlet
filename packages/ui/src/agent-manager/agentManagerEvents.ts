// Window events between the shell and the Agent Manager view (specs/agent-manager.md). The shell
// owns the keyboard shortcuts; the view owns its selection. Nothing here is persisted.
import type { PermissionShortcutAction } from "@/lib/permissionShortcuts.js";

const APPROVAL_SHORTCUT_EVENT = "orvlet:agent-manager-approval-shortcut";
const FOCUS_EVENT = "orvlet:agent-manager-focus";

/** ⇧⌘Y / ⇧⌘X while the Agent Manager is shown. Returns true when the selected entry answered. */
export function requestAgentManagerApprovalShortcut(action: PermissionShortcutAction): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(APPROVAL_SHORTCUT_EVENT, { detail: action, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addAgentManagerApprovalShortcutListener(
  listener: (action: PermissionShortcutAction) => boolean,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    if (event.defaultPrevented) return;
    const action = (event as CustomEvent<unknown>).detail;
    if (action !== "approve" && action !== "deny") return;
    if (listener(action)) event.preventDefault();
  };
  window.addEventListener(APPROVAL_SHORTCUT_EVENT, handler);
  return () => window.removeEventListener(APPROVAL_SHORTCUT_EVENT, handler);
}

/** Opening the Agent Manager while it is shown moves focus to its task list. */
export function requestAgentManagerFocus(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(FOCUS_EVENT));
}

export function addAgentManagerFocusListener(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(FOCUS_EVENT, listener);
  return () => window.removeEventListener(FOCUS_EVENT, listener);
}
