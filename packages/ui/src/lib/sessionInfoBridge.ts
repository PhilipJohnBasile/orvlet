// Request bridge to the Session info side pane tab (specs/session-info-panel.md "Opening"). The
// Tools landing and the add menu ask for the tab; only the workspace whose panel owner matches the
// request consumes it. Same pattern as the device screen bridge.
import { useEffect } from "react";
import { create } from "zustand";
import type { OpenSessionInfoSideTabRequest } from "@/lib/workspaceSidePane.js";

export interface SessionInfoOpenRequest extends OpenSessionInfoSideTabRequest {
  requestId: string;
  createdAt: number;
}

interface SessionInfoBridgeState {
  pendingRequest: SessionInfoOpenRequest | null;
  requestOpen: (request: OpenSessionInfoSideTabRequest) => string;
  consume: (requestId: string) => void;
}

export const useSessionInfoBridgeStore = create<SessionInfoBridgeState>((set, get) => ({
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

export function requestOpenSessionInfo(request: OpenSessionInfoSideTabRequest): string {
  return useSessionInfoBridgeStore.getState().requestOpen(request);
}

export function sessionInfoRequestWorkspaceKey(request: { workspacePath: string; workspaceIdentity?: string }): string {
  return request.workspaceIdentity?.trim() || request.workspacePath;
}

/** A request no workspace took within this time is dropped instead of opening later by surprise. */
export const SESSION_INFO_REQUEST_TTL_MS = 10_000;

/** Subscribed by the workspace panel owner (useAppPanels). */
export function useSessionInfoOpenBridge(
  ownWorkspaceKey: string,
  onOpen: (request: SessionInfoOpenRequest) => void,
): void {
  useEffect(() => {
    const handle = (request: SessionInfoOpenRequest | null) => {
      if (!request || sessionInfoRequestWorkspaceKey(request) !== ownWorkspaceKey) return;
      useSessionInfoBridgeStore.getState().consume(request.requestId);
      if (Date.now() - request.createdAt > SESSION_INFO_REQUEST_TTL_MS) return;
      onOpen(request);
    };
    handle(useSessionInfoBridgeStore.getState().pendingRequest);
    return useSessionInfoBridgeStore.subscribe((state) => handle(state.pendingRequest));
  }, [onOpen, ownWorkspaceKey]);
}
