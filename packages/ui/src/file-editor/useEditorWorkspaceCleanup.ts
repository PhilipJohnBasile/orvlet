// Closing a project's tab drops its edit tracking and next-edit locations (specs/editor-edit-flow.md,
// "Bounds across projects"); closing the last one drops everything. Mounted once per window, inside
// the tab store provider.
import { useEffect, useRef } from "react";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { useEditFlowStore } from "./editFlowStore.js";
import { useNextEditStore } from "./nextEditStore.js";

export function openWorkspaceKeys(tabs: readonly { kind: string; workspacePath?: string; workspaceIdentity?: string }[]): Set<string> {
  const keys = new Set<string>();
  for (const tab of tabs) {
    if (tab.kind !== "workspace" || !tab.workspacePath) continue;
    keys.add(tab.workspaceIdentity?.trim() || tab.workspacePath);
  }
  return keys;
}

/** Pure: what to keep now; null while the window has not restored its first tabs yet. */
export function editorWorkspacesToKeep(
  tabs: readonly { kind: string; workspacePath?: string; workspaceIdentity?: string }[],
  restoredBefore: boolean,
): Set<string> | null {
  const keys = openWorkspaceKeys(tabs);
  return keys.size === 0 && !restoredBefore ? null : keys;
}

export function useEditorWorkspaceCleanup(): void {
  const tabs = useTabStore((state) => state.tabs);
  const restored = useRef(false);
  useEffect(() => {
    const keys = editorWorkspacesToKeep(tabs.filter(isWorkspaceTab), restored.current);
    if (!keys) return;
    restored.current = true;
    useEditFlowStore.getState().retain(keys);
    useNextEditStore.getState().retain(keys);
  }, [tabs]);
}
