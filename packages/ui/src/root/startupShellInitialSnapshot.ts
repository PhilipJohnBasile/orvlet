import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import {
  readStartupShellSnapshot,
  type StartupShellSnapshot,
} from "@/lib/startupShellSnapshot.js";

const WORKSPACE_SIDEBAR_WIDTH_STORAGE_KEY = "orvlet:workspace-shell:sidebar-width-px";
const STARTUP_SIDEBAR_MIN_WIDTH_PX = 264;
const STARTUP_SIDEBAR_MAX_WIDTH_PX = 640;

let initialSnapshot: StartupShellSnapshot | null | undefined;

function detectPlatform(root: Element): StartupShellSnapshot["platform"] {
  return root.classList.contains("platform-mac-desktop") ? "mac" : "web";
}

/**
 * The cached shell this renderer started with. Read once per page so the shell painted before the
 * Local Host is ready and the overlay kept over the live shell use the same geometry.
 */
export function getInitialStartupShellSnapshot(): StartupShellSnapshot | null {
  if (initialSnapshot === undefined) {
    // A task window starts on a sidebar-free shell rather than the main window's cached layout.
    initialSnapshot =
      typeof window === "undefined" || isTaskWindow()
        ? null
        : readStartupShellSnapshot(detectPlatform(document.documentElement));
  }
  return initialSnapshot;
}

/**
 * Reads the persisted sidebar width used by WorkspaceShellLayout so StartupShell aligns to the
 * exact sidebar seam on frame 1, even before any startup snapshot has been written.
 */
export function readPersistedStartupSidebarWidthPx(): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(WORKSPACE_SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return Math.round(
      Math.max(STARTUP_SIDEBAR_MIN_WIDTH_PX, Math.min(parsed, STARTUP_SIDEBAR_MAX_WIDTH_PX)),
    );
  } catch {
    return null;
  }
}
