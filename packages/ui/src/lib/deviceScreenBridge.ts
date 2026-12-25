// Request bridge to the device screen side pane tab (specs/device-tools.md "Device screen pane").
// The add menu, the device list and the offer ask for the tab; only the workspace whose panel
// owner matches the request consumes it. Same pattern as the Background tasks bridge.
import { useEffect } from "react";
import { create } from "zustand";
import type { OpenDeviceScreenSideTabRequest } from "@/lib/workspaceSidePane.js";

export interface DeviceScreenOpenRequest extends OpenDeviceScreenSideTabRequest {
  requestId: string;
  createdAt: number;
}

export interface DeviceScreenCloseRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  platform: "ios" | "android";
  deviceId: string;
  rootSessionId?: string;
  requestId: string;
  createdAt: number;
}

export interface OpenDeviceScreenSnapshot {
  workspaceKey: string;
  taskId: string;
  platform: "ios" | "android";
  deviceId: string;
  name?: string;
}

interface DeviceScreenBridgeState {
  pendingRequest: DeviceScreenOpenRequest | null;
  pendingCloseRequest: DeviceScreenCloseRequest | null;
  openByWorkspace: Record<string, readonly OpenDeviceScreenSnapshot[]>;
  requestOpen: (request: OpenDeviceScreenSideTabRequest) => string;
  consume: (requestId: string) => void;
  requestClose: (request: Omit<DeviceScreenCloseRequest, "requestId" | "createdAt">) => string;
  consumeClose: (requestId: string) => void;
  publishOpenTabs: (workspaceKey: string, tabs: readonly OpenDeviceScreenSnapshot[]) => void;
}

export const useDeviceScreenBridgeStore = create<DeviceScreenBridgeState>((set, get) => ({
  pendingRequest: null,
  pendingCloseRequest: null,
  openByWorkspace: {},
  requestOpen: (request) => {
    const requestId = crypto.randomUUID();
    set({ pendingRequest: { ...request, requestId, createdAt: Date.now() } });
    return requestId;
  },
  consume: (requestId) => {
    if (get().pendingRequest?.requestId === requestId) set({ pendingRequest: null });
  },
  requestClose: (request) => {
    const requestId = crypto.randomUUID();
    set({ pendingCloseRequest: { ...request, requestId, createdAt: Date.now() } });
    return requestId;
  },
  consumeClose: (requestId) => {
    if (get().pendingCloseRequest?.requestId === requestId) set({ pendingCloseRequest: null });
  },
  publishOpenTabs: (workspaceKey, tabs) => {
    if (!workspaceKey.trim()) return;
    set((state) => ({
      openByWorkspace: {
        ...state.openByWorkspace,
        [workspaceKey]: tabs,
      },
    }));
  },
}));

export function requestOpenDeviceScreen(request: OpenDeviceScreenSideTabRequest): string {
  return useDeviceScreenBridgeStore.getState().requestOpen(request);
}

export function requestCloseDeviceScreen(
  request: Omit<DeviceScreenCloseRequest, "requestId" | "createdAt">,
): string {
  return useDeviceScreenBridgeStore.getState().requestClose(request);
}

export function publishOpenDeviceScreenTabs(
  workspaceKey: string,
  tabs: readonly OpenDeviceScreenSnapshot[],
): void {
  useDeviceScreenBridgeStore.getState().publishOpenTabs(workspaceKey, tabs);
}

export function listOpenDeviceScreenTabs(filter?: {
  workspaceKey?: string;
  taskId?: string;
}): OpenDeviceScreenSnapshot[] {
  const byWorkspace = useDeviceScreenBridgeStore.getState().openByWorkspace;
  const entries = filter?.workspaceKey
    ? [...(byWorkspace[filter.workspaceKey] ?? [])]
    : Object.values(byWorkspace).flat();
  if (filter?.taskId) {
    return entries.filter((entry) => entry.taskId === filter.taskId);
  }
  return entries;
}

export function deviceScreenRequestWorkspaceKey(request: { workspacePath: string; workspaceIdentity?: string }): string {
  return request.workspaceIdentity?.trim() || request.workspacePath;
}

/** A request no workspace took within this time is dropped instead of opening later by surprise. */
const DEVICE_SCREEN_REQUEST_TTL_MS = 10_000;

/** Subscribed by the workspace panel owner (useAppPanels). */
export function useDeviceScreenOpenBridge(
  ownWorkspaceKey: string,
  onOpen: (request: DeviceScreenOpenRequest) => void,
): void {
  useEffect(() => {
    const handle = (request: DeviceScreenOpenRequest | null) => {
      if (!request || deviceScreenRequestWorkspaceKey(request) !== ownWorkspaceKey) return;
      useDeviceScreenBridgeStore.getState().consume(request.requestId);
      if (Date.now() - request.createdAt > DEVICE_SCREEN_REQUEST_TTL_MS) return;
      onOpen(request);
    };
    handle(useDeviceScreenBridgeStore.getState().pendingRequest);
    return useDeviceScreenBridgeStore.subscribe((state) => handle(state.pendingRequest));
  }, [onOpen, ownWorkspaceKey]);
}

/** Subscribed by the workspace panel owner (useAppPanels) to detach a device tab on MCP `device_close`. */
export function useDeviceScreenCloseBridge(
  ownWorkspaceKey: string,
  onClose: (request: DeviceScreenCloseRequest) => void,
): void {
  useEffect(() => {
    const handle = (request: DeviceScreenCloseRequest | null) => {
      if (!request || deviceScreenRequestWorkspaceKey(request) !== ownWorkspaceKey) return;
      useDeviceScreenBridgeStore.getState().consumeClose(request.requestId);
      if (Date.now() - request.createdAt > DEVICE_SCREEN_REQUEST_TTL_MS) return;
      onClose(request);
    };
    handle(useDeviceScreenBridgeStore.getState().pendingCloseRequest);
    return useDeviceScreenBridgeStore.subscribe((state) => handle(state.pendingCloseRequest));
  }, [onClose, ownWorkspaceKey]);
}

/** A device tool call of a task booted, launched or installed on a device (the offer). */
export interface DeviceScreenOfferSignal {
  workspacePath: string;
  workspaceIdentity?: string;
  rootSessionId: string;
  device: { platform: "ios" | "android" | "vnc"; id: string; name: string };
  at: number;
}

export const useDeviceScreenOfferStore = create<{ last: DeviceScreenOfferSignal | null }>(() => ({ last: null }));

export function notifyDeviceScreenOffer(signal: Omit<DeviceScreenOfferSignal, "at">): void {
  useDeviceScreenOfferStore.setState({ last: { ...signal, at: Date.now() } });
}
