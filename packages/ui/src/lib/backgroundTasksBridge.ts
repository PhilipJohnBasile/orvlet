// Request bridge to the Background tasks side pane tab (specs/background-tasks.md). Conversation
// surfaces (composer, tool cards) ask for the tab; only the workspace whose panel owner matches
// the request consumes it. Same pattern as the environment browser bridge.
import { useEffect } from "react";
import { create } from "zustand";
import type { OpenBackgroundTasksSideTabRequest } from "@/lib/workspaceSidePane.js";

export interface BackgroundTasksOpenRequest extends OpenBackgroundTasksSideTabRequest {
  requestId: string;
  createdAt: number;
  /** Open in the lower region (the layout suggestion's "Show below Browser"). */
  region?: "lower";
}

interface BackgroundTasksBridgeState {
  pendingRequest: BackgroundTasksOpenRequest | null;
  requestOpen: (request: OpenBackgroundTasksSideTabRequest & { region?: "lower" }) => string;
  consume: (requestId: string) => void;
}

export const useBackgroundTasksBridgeStore = create<BackgroundTasksBridgeState>((set, get) => ({
  pendingRequest: null,
  requestOpen: (request) => {
    const requestId = crypto.randomUUID();
    set({ pendingRequest: { ...request, requestId, createdAt: Date.now() } });
    return requestId;
  },
  consume: (requestId) => {
    if (get().pendingRequest?.requestId === requestId) set({ pendingRequest: null });
  },
}));

export function requestOpenBackgroundTasks(
  request: OpenBackgroundTasksSideTabRequest & { region?: "lower" },
): string {
  return useBackgroundTasksBridgeStore.getState().requestOpen(request);
}

export function backgroundTasksRequestWorkspaceKey(request: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return request.workspaceIdentity?.trim() || request.workspacePath;
}

/** A request no workspace took within this time is dropped instead of opening later by surprise. */
const BACKGROUND_TASKS_REQUEST_TTL_MS = 10_000;

/** Subscribed by the workspace panel owner (useAppPanels). */
export function useBackgroundTasksOpenBridge(
  ownWorkspaceKey: string,
  onOpen: (request: BackgroundTasksOpenRequest) => void,
): void {
  useEffect(() => {
    const handle = (request: BackgroundTasksOpenRequest | null) => {
      if (!request || backgroundTasksRequestWorkspaceKey(request) !== ownWorkspaceKey) return;
      useBackgroundTasksBridgeStore.getState().consume(request.requestId);
      if (Date.now() - request.createdAt > BACKGROUND_TASKS_REQUEST_TTL_MS) return;
      onOpen(request);
    };
    handle(useBackgroundTasksBridgeStore.getState().pendingRequest);
    return useBackgroundTasksBridgeStore.subscribe((state) => handle(state.pendingRequest));
  }, [onOpen, ownWorkspaceKey]);
}

/** A task of this window started background work (specs/background-tasks.md, Layout suggestion). */
export interface BackgroundWorkStartedSignal {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rootSessionId: string;
  at: number;
}

export const useBackgroundWorkStartedStore = create<{ last: BackgroundWorkStartedSignal | null }>(
  () => ({ last: null }),
);

export function notifyBackgroundWorkStarted(signal: Omit<BackgroundWorkStartedSignal, "at">): void {
  useBackgroundWorkStartedStore.setState({ last: { ...signal, at: Date.now() } });
}
