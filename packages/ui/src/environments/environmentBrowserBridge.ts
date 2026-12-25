// Request bridge from environment UI (header panel) to the workspace's browser pane opener.
// Same pattern as useModelTrajectoryOpenBridge: a singleton request consumed by the matching workspace.
// The consumer reports the browser tab it opened, so the panel can address that tab later
// (preview color scheme, specs/project-environments.md "Preview").
import { useEffect } from "react";
import { create } from "zustand";

export type PreviewColorScheme = "light" | "dark";

interface PendingEnvironmentBrowserRequest {
  requestId: string;
  workspaceKey: string;
  url: string;
}

/** The last preview a workspace opened in a browser tab. Renderer-memory projection only. */
export interface EnvironmentBrowserPreview {
  requestId: string;
  workspaceKey: string;
  url: string;
  tabId: string;
  /** Last color scheme the user chose for this tab; `null` follows the system. */
  colorScheme: PreviewColorScheme | null;
}

interface EnvironmentBrowserBridgeState {
  pendingRequest: PendingEnvironmentBrowserRequest | null;
  lastOpenedByWorkspace: Record<string, EnvironmentBrowserPreview>;
  /** Queues an open request for the workspace's browser pane; returns its request id. */
  requestOpen: (workspaceKey: string, url: string) => string;
  consumeRequest: (requestId: string) => void;
  /** Records the tab a consumed request opened; `null` means no tab was created. */
  recordOpened: (request: PendingEnvironmentBrowserRequest, tabId: string | null) => void;
  setPreviewColorScheme: (
    workspaceKey: string,
    tabId: string,
    colorScheme: PreviewColorScheme | null,
  ) => void;
}

export const useEnvironmentBrowserBridgeStore = create<EnvironmentBrowserBridgeState>((set, get) => ({
  pendingRequest: null,
  lastOpenedByWorkspace: {},
  requestOpen: (workspaceKey, url) => {
    const requestId = crypto.randomUUID();
    set({ pendingRequest: { requestId, workspaceKey, url } });
    return requestId;
  },
  consumeRequest: (requestId) => {
    if (get().pendingRequest?.requestId === requestId) set({ pendingRequest: null });
  },
  recordOpened: (request, tabId) => {
    const next = { ...get().lastOpenedByWorkspace };
    if (tabId) {
      next[request.workspaceKey] = { ...request, tabId, colorScheme: null };
    } else {
      delete next[request.workspaceKey];
    }
    set({ lastOpenedByWorkspace: next });
  },
  setPreviewColorScheme: (workspaceKey, tabId, colorScheme) => {
    const current = get().lastOpenedByWorkspace[workspaceKey];
    if (!current || current.tabId !== tabId) return;
    set({
      lastOpenedByWorkspace: {
        ...get().lastOpenedByWorkspace,
        [workspaceKey]: { ...current, colorScheme },
      },
    });
  },
}));

/** Only http(s) URLs are forwarded to the browser pane. */
export function isPreviewableUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Delivers a pending request to the workspace that owns it: consumes it, opens previewable URLs
 * and records the opened tab id. Returns the recorded tab id (null when nothing was opened).
 */
export function deliverEnvironmentBrowserRequest(
  ownWorkspaceKey: string,
  request: PendingEnvironmentBrowserRequest | null,
  onOpenUrl: (url: string) => string | null | void,
): string | null {
  if (!request || request.workspaceKey !== ownWorkspaceKey) return null;
  const store = useEnvironmentBrowserBridgeStore.getState();
  store.consumeRequest(request.requestId);
  if (!isPreviewableUrl(request.url)) return null;
  const opened = onOpenUrl(request.url);
  const tabId = typeof opened === "string" && opened ? opened : null;
  store.recordOpened(request, tabId);
  return tabId;
}

/**
 * Subscribed by the workspace panel owner (useAppPanels); opens matching requests in the browser
 * pane. `onOpenUrl` returns the id of the browser tab it created, or null/undefined for none.
 */
export function useEnvironmentBrowserOpenBridge(
  ownWorkspaceKey: string,
  onOpenUrl: (url: string) => string | null | void,
): void {
  useEffect(() => {
    const handle = (request: PendingEnvironmentBrowserRequest | null) => {
      deliverEnvironmentBrowserRequest(ownWorkspaceKey, request, onOpenUrl);
    };
    handle(useEnvironmentBrowserBridgeStore.getState().pendingRequest);
    return useEnvironmentBrowserBridgeStore.subscribe((state) => handle(state.pendingRequest));
  }, [onOpenUrl, ownWorkspaceKey]);
}
