// What this renderer page is (specs/desktop-windows.md): a main window, a task window that shares
// its owner window's Local Host, or the Quick Entry panel. Read from the page URL, which Main sets
// when it loads the window, so it is known before any store module restores state.
import {
  DESKTOP_WINDOW_ROLE_QUERY_KEY,
  parseDesktopWindowRole,
  type DesktopWindowRole,
} from "@orvlet/shared/desktopWindows";

let cachedRole: DesktopWindowRole | null = null;

export function getDesktopWindowRole(): DesktopWindowRole {
  if (cachedRole) return cachedRole;
  try {
    const search = typeof globalThis.location === "undefined" ? "" : globalThis.location.search;
    cachedRole = parseDesktopWindowRole(
      new URLSearchParams(search).get(DESKTOP_WINDOW_ROLE_QUERY_KEY),
    );
  } catch {
    cachedRole = "main";
  }
  return cachedRole;
}

/** A task window: one task of the owner window's Local Host; no split view, groups or tab restore. */
export function isTaskWindow(): boolean {
  return getDesktopWindowRole() === "task";
}
