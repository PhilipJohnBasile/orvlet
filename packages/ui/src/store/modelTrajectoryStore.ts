import { create } from "zustand";

/**
 * Request-bridge store for opening the "Model Call Track" sidebar.
 *
 * Background: the trigger entries are in the task context menu / Header menu, hung very deep; and the sidebar tab state
 * is per-workspace useAppPanels. To avoid threading a new prop through the whole task list tree,
 * a simple standalone store is used here as a bridge: the menu writes a pending request and the target workspace's
 * useAppPanels subscribes and consumes it (matched by workspaceKey, so multiple workspace instances aren't opened).
 */
interface ModelTrajectoryOpenRequest {
  /** The unique request id; repeated clicks on the same task can also trigger consumption. */
  requestId: string;
  taskId: string;
  /** workspaceIdentity?.trim() || workspacePath, used to locate the target workspace in the sidebar. */
  workspaceKey: string;
  title?: string | null;
}

interface ModelTrajectoryStoreState {
  pendingRequest: ModelTrajectoryOpenRequest | null;
  requestOpen: (request: Omit<ModelTrajectoryOpenRequest, "requestId">) => void;
  consumeRequest: (requestId: string) => void;
}

declare global {
  interface Window {
    __orvletModelTrajectoryStoreE2E?: typeof useModelTrajectoryStore;
  }
}

let requestSeq = 0;

export const useModelTrajectoryStore = create<ModelTrajectoryStoreState>((set) => ({
  pendingRequest: null,
  requestOpen: (request) => {
    requestSeq += 1;
    set({
      pendingRequest: { ...request, requestId: `model-trajectory-open:${requestSeq}` },
    });
  },
  consumeRequest: (requestId) => {
    set((state) =>
      state.pendingRequest?.requestId === requestId ? { pendingRequest: null } : state,
    );
  },
}));

// E2E Need to double workspace Verification directly in the shell request bridge → The goal workspace side pane The full link.
// Header The menu is linked only to the current header of activeTaskId, It can not be used as a shell ( split pane)Stable test entrance;
// and __orvletSessionStoreE2E Keep the same pattern, exposure store It is not a test-based business realization.
if (typeof window !== "undefined") {
  window.__orvletModelTrajectoryStoreE2E = useModelTrajectoryStore;
}
