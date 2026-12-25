import type { ShortcutCommandId } from "@orvlet/shared";

/**
 * App control requests inside one window (specs/app-control-tools.md). The workspace App applies an
 * agent command; surfaces it does not own (the sidebar's file tree and view, the open task's plans,
 * Split View's window commands) answer through these window events. A request returns true only when
 * a mounted surface handled it, so the agent is told the truth.
 */
const SURFACE_EVENT = "orvlet:app-control-surface";
const SHORTCUT_EVENT = "orvlet:app-control-shortcut";

export type AppControlSurfaceRequest =
  | { kind: "files"; workspaceKey: string }
  /**
   * Open a workspace file in the editor at a line (Settings -> Repository wiki citations,
   * specs/repo-wiki.md "Citation jump-to-line"). `path` is absolute and inside the workspace.
   */
  | { kind: "open-file"; workspaceKey: string; path: string; line?: number }
  | { kind: "plan"; taskId: string }
  | { kind: "sidebar-view"; view: "folders" | "collections" | "timeline" };

export function requestAppControlSurface(request: AppControlSurfaceRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(SURFACE_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** `handle` returns true when it applied the request. */
export function addAppControlSurfaceListener<K extends AppControlSurfaceRequest["kind"]>(
  kind: K,
  handle: (request: Extract<AppControlSurfaceRequest, { kind: K }>) => boolean,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    if (event.defaultPrevented) return;
    const detail = (event as CustomEvent<unknown>).detail as AppControlSurfaceRequest | null;
    if (!detail || detail.kind !== kind) return;
    if (handle(detail as Extract<AppControlSurfaceRequest, { kind: K }>)) event.preventDefault();
  };
  window.addEventListener(SURFACE_EVENT, listener);
  return () => window.removeEventListener(SURFACE_EVENT, listener);
}

/** Runs a window shortcut command through the same handlers as its key or menu item. */
export function dispatchAppControlShortcut(commandId: ShortcutCommandId): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(SHORTCUT_EVENT, { detail: { commandId } }));
}

export function addAppControlShortcutListener(listener: (commandId: ShortcutCommandId) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as { commandId?: unknown } | null;
    if (typeof detail?.commandId === "string") listener(detail.commandId as ShortcutCommandId);
  };
  window.addEventListener(SHORTCUT_EVENT, handler);
  return () => window.removeEventListener(SHORTCUT_EVENT, handler);
}
