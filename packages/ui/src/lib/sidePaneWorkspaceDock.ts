// Per-workspace dock side of the side pane (specs/side-pane-layout.md, "Dock per workspace", row 2480).
// Renderer-local preference: workspace identity (identity if set, else path) -> "left" | "right".
import type { SidePaneDock } from "@/lib/sidePaneRegionLayoutStore.js";

export const SIDE_PANE_WORKSPACE_DOCK_STORAGE_KEY = "orvlet-side-pane-workspace-dock:v1";
export const MAX_SIDE_PANE_WORKSPACE_DOCKS = 64;

type DockStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): DockStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Insertion-ordered map; the most recently written workspace is last. */
function readDocks(storage: DockStorage | null): Map<string, SidePaneDock> {
  const docks = new Map<string, SidePaneDock>();
  try {
    const parsed = JSON.parse(storage?.getItem(SIDE_PANE_WORKSPACE_DOCK_STORAGE_KEY) ?? "null") as unknown;
    const entries = (parsed as { version?: unknown; entries?: unknown } | null)?.entries;
    if ((parsed as { version?: unknown } | null)?.version !== 1 || !Array.isArray(entries)) return docks;
    for (const entry of entries) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || entry[0] === "") continue;
      if (entry[1] === "left" || entry[1] === "right") docks.set(entry[0], entry[1]);
    }
  } catch {
    // Corrupt JSON or blocked storage: no remembered docks.
  }
  return docks;
}

/** The dock this workspace was last given, or null when it never had its own (the window layout applies). */
export function readWorkspaceSidePaneDock(
  workspaceKey: string,
  storage: DockStorage | null = defaultStorage(),
): SidePaneDock | null {
  return workspaceKey ? (readDocks(storage).get(workspaceKey) ?? null) : null;
}

/** Remembers the dock for one workspace; the oldest entries beyond the bound are dropped. */
export function writeWorkspaceSidePaneDock(
  workspaceKey: string,
  dock: SidePaneDock,
  storage: DockStorage | null = defaultStorage(),
): void {
  if (!workspaceKey) return;
  try {
    const docks = readDocks(storage);
    if (docks.get(workspaceKey) === dock) return;
    docks.delete(workspaceKey);
    docks.set(workspaceKey, dock);
    const entries = [...docks].slice(-MAX_SIDE_PANE_WORKSPACE_DOCKS);
    storage?.setItem(SIDE_PANE_WORKSPACE_DOCK_STORAGE_KEY, JSON.stringify({ version: 1, entries }));
  } catch {
    // No writable storage: the live dock keeps working.
  }
}
