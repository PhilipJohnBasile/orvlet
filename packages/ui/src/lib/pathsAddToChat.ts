// Adds local file paths to the listening new-task composer, the same way the attachment picker does
// (specs/dock-file-drop.md: files opened with Orvlet from Finder, the Dock or other apps). Pure DOM
// plumbing; no state is kept here.

export const PATHS_ADD_TO_CHAT_EVENT = "orvlet:add-paths-to-chat";

export interface PathsAddToChatDetail {
  paths: string[];
  /** Project identity (`workspaceIdentity?.trim() || workspacePath`); only that project's composer takes them. */
  workspaceKey: string;
}

export function isPathsAddToChatEvent(event: Event): event is CustomEvent<PathsAddToChatDetail> {
  if (event.type !== PATHS_ADD_TO_CHAT_EVENT || !("detail" in event)) return false;
  const detail = (event as CustomEvent<unknown>).detail as Partial<PathsAddToChatDetail> | null;
  return (
    typeof detail === "object" &&
    detail !== null &&
    Array.isArray(detail.paths) &&
    detail.paths.every((path) => typeof path === "string" && path.length > 0) &&
    typeof detail.workspaceKey === "string"
  );
}

/** Dispatches a cancelable event; true when a composer took the paths. */
export function requestPathsAddToChat(detail: PathsAddToChatDetail): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent<PathsAddToChatDetail>(PATHS_ADD_TO_CHAT_EVENT, { detail, cancelable: true });
  return !window.dispatchEvent(event);
}

/**
 * Whether a composer takes the paths: only the new-task draft composer of that project, so a
 * composer of another task that is still mounted while the new draft opens never takes them. Pure.
 */
export function composerAcceptsPaths(
  detail: PathsAddToChatDetail,
  composer: { workspaceKey: string; isNewTaskDraft: boolean },
): boolean {
  return composer.isNewTaskDraft && detail.workspaceKey === composer.workspaceKey;
}
