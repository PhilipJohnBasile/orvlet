/**
 * Orvlet session UI state store
 *
 * a tab matching one workspace, Therefore, the conversation must also be related workspace The bottle is preserved.
 * When changing the tag page, the current task, the draft style in the input and the initial state will not line up each other.
 */
import { create } from "zustand";
import { shouldExposeE2EStoreBridge } from "@/lib/e2eStoreBridge.js";
import { type OrvletSessionStoreState } from "./orvletSessionStoreTypes.js";
import { getWorkspaceState } from "./orvletSessionStoreSelectors.js";
import { createNavigationSlice } from "./orvletSessionStoreNavigation.js";
import { createTaskSlice } from "./orvletSessionStoreTaskSlice.js";
import { createWorkspaceSlice } from "./orvletSessionStoreWorkspaceSlice.js";
import { uiMemoryDiagnosticsRegistry } from "@/lib/memoryDiagnostics.js";

export const useOrvletSessionStore = create<OrvletSessionStoreState>()((set, get) => ({
  workspaces: {},
  ...createNavigationSlice(set, get),
  ...createWorkspaceSlice(set),
  ...createTaskSlice(set),
  getWorkspaceState: (workspacePath: string, workspaceIdentity?: string) =>
    getWorkspaceState(get(), workspacePath, workspaceIdentity),
}));

type OrvletSessionStoreE2EBridge = typeof useOrvletSessionStore;

declare global {
  interface Window {
    __orvletSessionStoreE2E?: OrvletSessionStoreE2EBridge;
  }
}

if (shouldExposeE2EStoreBridge()) {
  // E2E Diagnostic entrance is required WDIO Open and cannot be reused ORVLET_ENV=test, Avoid product testing environment exposure to a changing global situation store.
  window.__orvletSessionStoreE2E = useOrvletSessionStore;
}

// ────────────────────────────────────────────
// Re-exports: Keep outside `from '@/store/orvletSessionStore'` The import route continues to work
// ────────────────────────────────────────────
export * from "./orvletSessionStoreTypes.js";
export * from "./orvletSessionStoreSelectors.js";
// Re-export navigation types used externally:
export type {
  TaskNavigationHistory,
  TaskNavEntry,
  WorkspaceNavEntry,
} from "@/lib/taskNavigationHistory.js";

// Memory Diagnostic Calculator: workspace The whole bar is not removed route, first down the log.
uiMemoryDiagnosticsRegistry.register("sessionStore", () => ({
  workspaces: Object.keys(useOrvletSessionStore.getState().workspaces).length,
}));
