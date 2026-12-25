// Gives the side pane its dock side per workspace (specs/side-pane-layout.md, "Dock per workspace", row 2480).
import { useEffect } from "react";
import { useSidePaneRegionLayoutStore } from "@/lib/sidePaneRegionLayoutStore.js";
import { readWorkspaceSidePaneDock, writeWorkspaceSidePaneDock } from "@/lib/sidePaneWorkspaceDock.js";

/**
 * Applies the workspace's remembered dock when it becomes the shown workspace, and remembers the dock
 * whenever the user changes it while that workspace is shown. A workspace that never had its own dock
 * keeps the current one until the user moves the pane.
 */
export function useWorkspaceSidePaneDock(workspaceKey: string): void {
  useEffect(() => {
    if (!workspaceKey) return undefined;
    const store = useSidePaneRegionLayoutStore;
    const stored = readWorkspaceSidePaneDock(workspaceKey);
    if (stored && stored !== store.getState().dock) store.getState().setDock(stored);
    let previous = store.getState().dock;
    return store.subscribe((state) => {
      if (state.dock === previous) return;
      previous = state.dock;
      writeWorkspaceSidePaneDock(workspaceKey, state.dock);
    });
  }, [workspaceKey]);
}
