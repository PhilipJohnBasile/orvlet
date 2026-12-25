// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Main-side MCP bridge handler for the Local Device Panel 4-tool toolkit
// (specs/device-tools.md, WS-2F): device.list, device.open, device.screenshot, device.close.
// Main owns native simulator/emulator actions, pinned agent-device command formatting, and explicit
// confirmation gates; the window renderer owns visible Device-panel bindings. Electron-free.
import {
  LOCAL_DEVICE_HOST_ID, MCP_BRIDGE_DEVICE_MAX_DEVICES, mcpBridgeError,
  type McpBridgeClientInfo, type McpBridgeDeviceCloseResult, type McpBridgeDeviceListResult,
  type McpBridgeDeviceMethod, type McpBridgeDeviceOpenResult, type McpBridgeDevicePlatform,
  type McpBridgeDeviceScreenshotResult, type McpBridgeOpenDevicePanelEntry, type McpBridgeParams,
  type McpBridgeWorkspace,
} from "@orvlet/shared/mcp-bridge";
import { isAndroidEmulatorSerial, isIosSimulatorUdid } from "@orvlet/shared/mobile-devices";
import type { LocalDeviceBackend, LocalDeviceDiscoveredItem } from "../mobileDevices/localDeviceBackend.js";
import type { McpBridgeRelay } from "./mcpBridgeRelay.js";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

export interface McpBridgeDeviceApproval {
  readonly client: McpBridgeClientInfo;
  readonly action: "open" | "shutdown";
  readonly platform: McpBridgeDevicePlatform;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly needsBoot?: boolean;
  readonly title: string;
  readonly detail: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

export interface McpBridgeDeviceDeps {
  readonly relay: Pick<McpBridgeRelay, "windows" | "ask">;
  readonly workspaces: (signal: AbortSignal) => Promise<Array<{ windowId: number; workspace: McpBridgeWorkspace }>>;
  readonly backend: LocalDeviceBackend;
  readonly confirmDevice?: (windowId: number, request: McpBridgeDeviceApproval, signal: AbortSignal) => Promise<boolean>;
  readonly log: (message: string) => void;
  readonly approvalTimeoutMs?: number;
  readonly openedDevices?: Map<string, { platform: McpBridgeDevicePlatform; deviceId: string; name: string }>;
}

const APPROVAL_TIMEOUT_MS = 50_000;

function refuse(code: Parameters<typeof mcpBridgeError>[0], message: string): never {
  throw new McpBridgeRequestError(mcpBridgeError(code, message));
}

function deviceKey(platform: McpBridgeDevicePlatform, deviceId: string): string {
  return `${platform}:${platform === "ios" ? deviceId.toUpperCase() : deviceId}`;
}

function assertLocalHost(hostId: string | undefined): void {
  if (hostId !== undefined && hostId !== LOCAL_DEVICE_HOST_ID) {
    refuse("refused", `Only the local macOS device host ("${LOCAL_DEVICE_HOST_ID}") is supported; remote SSH device hosts are out of scope.`);
  }
}

async function resolveTargetWindow(
  deps: McpBridgeDeviceDeps,
  workspace: string | undefined,
  signal: AbortSignal,
): Promise<number | undefined> {
  if (workspace) {
    const match = (await deps.workspaces(signal)).find((entry) => entry.workspace.workspace === workspace);
    if (match) return match.windowId;
  }
  return deps.relay.windows()[0];
}

async function queryOpenPanelDevices(
  deps: McpBridgeDeviceDeps,
  params: { taskId?: string; workspace?: string },
  signal: AbortSignal,
): Promise<McpBridgeOpenDevicePanelEntry[]> {
  const windowId = await resolveTargetWindow(deps, params.workspace, signal);
  if (windowId === undefined) return [];
  const outcome = await deps.relay.ask(windowId, "device.list", params, signal);
  if (!outcome.ok || !outcome.result || typeof outcome.result !== "object") return [];
  const openDevices = (outcome.result as { openDevices?: unknown }).openDevices;
  return Array.isArray(openDevices) ? (openDevices as McpBridgeOpenDevicePanelEntry[]) : [];
}

async function requestConfirmation(
  deps: McpBridgeDeviceDeps,
  windowId: number,
  approval: McpBridgeDeviceApproval,
  signal: AbortSignal,
): Promise<void> {
  if (!deps.confirmDevice) {
    refuse("unavailable", "Orvlet cannot ask you to confirm this device action right now. Nothing was changed.");
  }
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), deps.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS);
  const onAbort = () => timeout.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const confirmed = await deps.confirmDevice(windowId, approval, timeout.signal);
    if (signal.aborted) refuse("unavailable", "The request was cancelled.");
    if (!confirmed) {
      refuse("refused", timeout.signal.aborted
        ? "Nobody confirmed the device action in Orvlet. Nothing was changed."
        : "The user did not allow the device action in Orvlet. Nothing was changed.");
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

function selectDeviceToOpen(
  discovered: readonly LocalDeviceDiscoveredItem[],
  params: McpBridgeParams<"device.open">,
): LocalDeviceDiscoveredItem {
  if (params.deviceId) {
    const needle = params.deviceId.trim();
    const match = discovered.find((item) => {
      if (params.platform && item.platform !== params.platform) return false;
      if (item.platform === "ios") return item.deviceId.toUpperCase() === needle.toUpperCase();
      return item.deviceId === needle || item.avd === needle || `avd:${item.avd ?? ""}` === needle;
    });
    if (!match) refuse("not_found", `No local ${params.platform ?? ""} device matches "${needle}". Call device_list first.`);
    return match;
  }
  const candidates = params.platform ? discovered.filter((item) => item.platform === params.platform) : discovered;
  if (candidates.length === 0) refuse("not_found", "No local iOS Simulator or Android Emulator is available on this Mac.");
  if (!params.platform && new Set(candidates.map((item) => item.platform)).size > 1) {
    refuse("invalid_params", "Both iOS and Android devices exist locally. Pass platform (\"ios\" or \"android\") or a specific deviceId from device_list.");
  }
  return candidates.find((item) => item.state === "booted") ?? candidates[0]!;
}

function resolveOpenDeviceTarget(
  openPanels: readonly McpBridgeOpenDevicePanelEntry[],
  tracked: ReadonlyMap<string, { platform: McpBridgeDevicePlatform; deviceId: string; name: string }>,
  params: { deviceId?: string; platform?: McpBridgeDevicePlatform },
): { platform: McpBridgeDevicePlatform; deviceId: string; name: string } {
  const combined = new Map(tracked);
  for (const panel of openPanels) {
    combined.set(deviceKey(panel.platform, panel.deviceId), {
      platform: panel.platform, deviceId: panel.deviceId, name: panel.name ?? panel.deviceId,
    });
  }
  if (params.deviceId) {
    const needle = params.deviceId.trim();
    const inferred = params.platform ?? (isIosSimulatorUdid(needle) ? "ios" : isAndroidEmulatorSerial(needle) ? "android" : undefined);
    const hit = [...combined.values()].find((entry) => {
      if (inferred && entry.platform !== inferred) return false;
      return entry.platform === "ios" ? entry.deviceId.toUpperCase() === needle.toUpperCase() : entry.deviceId === needle;
    });
    if (!hit) refuse("not_found", `Device "${needle}" is not open in the Device panel. Call device_open first.`);
    return hit;
  }
  const matches = [...combined.values()].filter((entry) => !params.platform || entry.platform === params.platform);
  if (matches.length === 0) refuse("not_found", "No local device is currently open in the Device panel. Call device_open first.");
  if (matches.length > 1) refuse("invalid_params", "Multiple devices are open in the Device panel. Pass deviceId from device_list.");
  return matches[0]!;
}

export async function handleDeviceBridgeMethod(
  deps: McpBridgeDeviceDeps,
  method: McpBridgeDeviceMethod,
  rawParams: unknown,
  client: McpBridgeClientInfo,
  signal: AbortSignal,
): Promise<unknown> {
  const tracked = deps.openedDevices ?? new Map();
  const caller = client.name.trim() || "An app";

  switch (method) {
    case "device.list": {
      const params = rawParams as McpBridgeParams<"device.list">;
      assertLocalHost(params.hostId);
      const [discovery, panelDevices] = await Promise.all([
        deps.backend.discover(signal),
        queryOpenPanelDevices(deps, params, signal),
      ]);
      const openKeys = new Set<string>([...panelDevices.map((d) => deviceKey(d.platform, d.deviceId)), ...tracked.keys()]);
      const openMerged = new Map<string, McpBridgeOpenDevicePanelEntry>();
      for (const entry of tracked.values()) openMerged.set(deviceKey(entry.platform, entry.deviceId), { ...entry });
      for (const panel of panelDevices) openMerged.set(deviceKey(panel.platform, panel.deviceId), panel);
      const result: McpBridgeDeviceListResult = {
        hostId: LOCAL_DEVICE_HOST_ID,
        supported: discovery.supported,
        capabilities: discovery.capabilities,
        devices: discovery.devices.slice(0, MCP_BRIDGE_DEVICE_MAX_DEVICES).map((device) => ({
          hostId: LOCAL_DEVICE_HOST_ID, platform: device.platform, deviceId: device.deviceId,
          name: device.name, state: device.state,
          ...(device.detail ? { detail: device.detail } : {}),
          ...(device.avd ? { avd: device.avd } : {}),
          openInPanel: openKeys.has(deviceKey(device.platform, device.deviceId)),
        })),
        openDevices: [...openMerged.values()].slice(0, MCP_BRIDGE_DEVICE_MAX_DEVICES),
        notes: discovery.notes.slice(0, 16),
      };
      deps.log("[mcp-bridge] device.list");
      return result;
    }

    case "device.open": {
      const params = rawParams as McpBridgeParams<"device.open">;
      assertLocalHost(params.hostId);
      const windowId = await resolveTargetWindow(deps, params.workspace, signal);
      if (windowId === undefined) refuse("unavailable", "No Orvlet window is open.");
      const discovery = await deps.backend.discover(signal);
      if (!discovery.supported) refuse("unavailable", discovery.notes[0] ?? "Local simulators and emulators are not available on this Mac.");
      const chosen = selectDeviceToOpen(discovery.devices, params);
      const needsBoot = chosen.state !== "booted";
      const platformLabel = chosen.platform === "ios" ? "iOS Simulator" : "Android Emulator";
      if (params.viaAgent === true || needsBoot) {
        await requestConfirmation(deps, windowId, {
          client, action: "open", platform: chosen.platform, deviceId: chosen.deviceId,
          deviceName: chosen.name, needsBoot,
          title: needsBoot ? `Allow ${caller} to boot and open ${chosen.name}?` : `Allow ${caller} to open ${chosen.name} in the Device panel?`,
          detail: `${platformLabel}: ${chosen.name} (${chosen.deviceId})\n${needsBoot ? "This will boot the local simulator/emulator and display it in the Device panel." : "This will bind the running local device in the Device panel and return a pinned agent-device CLI command."}`,
          confirmLabel: needsBoot ? "Boot & Open" : "Open Device", cancelLabel: "Don't Open",
        }, signal);
      }
      let booted;
      try {
        booted = await deps.backend.boot({ platform: chosen.platform, deviceId: chosen.deviceId, ...(chosen.avd ? { avd: chosen.avd } : {}) }, signal);
      } catch (error) {
        refuse("unavailable", error instanceof Error ? error.message : "Could not boot the local device.");
      }
      const panelOutcome = await deps.relay.ask(windowId, "device.open", {
        platform: booted.platform, deviceId: booted.deviceId, name: booted.name,
        ...(params.taskId ? { taskId: params.taskId } : {}),
        ...(params.workspace ? { workspace: params.workspace } : {}),
      }, signal);
      const openedInPanel = panelOutcome.ok && Boolean((panelOutcome.result as { openedInPanel?: unknown } | undefined)?.openedInPanel);
      tracked.set(deviceKey(booted.platform, booted.deviceId), { platform: booted.platform, deviceId: booted.deviceId, name: booted.name });
      const cli = await deps.backend.buildAgentDeviceCommand({ platform: booted.platform, deviceId: booted.deviceId });
      const result: McpBridgeDeviceOpenResult = {
        hostId: LOCAL_DEVICE_HOST_ID, deviceId: booted.deviceId, platform: booted.platform,
        name: booted.name, state: "booted", openedInPanel,
        agentDeviceCommand: cli.command, agentDeviceAvailable: cli.available,
        ...(cli.note ? { note: cli.note } : {}),
      };
      deps.log("[mcp-bridge] device.open");
      return result;
    }

    case "device.screenshot": {
      const params = rawParams as McpBridgeParams<"device.screenshot">;
      assertLocalHost(params.hostId);
      const panelDevices = await queryOpenPanelDevices(deps, params, signal);
      const target = resolveOpenDeviceTarget(panelDevices, tracked, params);
      try {
        const shot = await deps.backend.screenshot({ platform: target.platform, deviceId: target.deviceId }, signal);
        const result: McpBridgeDeviceScreenshotResult = {
          hostId: LOCAL_DEVICE_HOST_ID, deviceId: target.deviceId, platform: target.platform,
          mimeType: "image/png", byteLength: shot.png.byteLength, capturedAt: shot.capturedAt,
          ...(shot.width !== undefined ? { width: shot.width } : {}),
          ...(shot.height !== undefined ? { height: shot.height } : {}),
          ...(shot.dataBase64 ? { dataBase64: shot.dataBase64 } : {}),
          ...(shot.filePath ? { filePath: shot.filePath } : {}),
        };
        deps.log("[mcp-bridge] device.screenshot");
        return result;
      } catch (error) {
        refuse("unavailable", error instanceof Error ? error.message : "Device screenshot failed.");
      }
    }

    case "device.close": {
      const params = rawParams as McpBridgeParams<"device.close">;
      assertLocalHost(params.hostId);
      const panelDevices = await queryOpenPanelDevices(deps, params, signal);
      const target = resolveOpenDeviceTarget(panelDevices, tracked, params);
      const shutdownRequested = params.shutdown === true;
      const windowId = await resolveTargetWindow(deps, params.workspace, signal);
      if (shutdownRequested) {
        if (windowId === undefined) refuse("unavailable", "No Orvlet window is open to confirm shutdown.");
        const platformLabel = target.platform === "ios" ? "iOS Simulator" : "Android Emulator";
        await requestConfirmation(deps, windowId, {
          client, action: "shutdown", platform: target.platform, deviceId: target.deviceId, deviceName: target.name,
          title: `Allow ${caller} to shut down ${target.name}?`,
          detail: `${platformLabel}: ${target.name} (${target.deviceId})\nThis detaches the device from the Device panel and shuts down the running local simulator/emulator.`,
          confirmLabel: "Shut Down", cancelLabel: "Keep Running",
        }, signal);
      }
      let closedInPanel = false;
      if (windowId !== undefined) {
        const panelOutcome = await deps.relay.ask(windowId, "device.close", {
          platform: target.platform, deviceId: target.deviceId,
          ...(params.taskId ? { taskId: params.taskId } : {}),
          ...(params.workspace ? { workspace: params.workspace } : {}),
        }, signal);
        closedInPanel = panelOutcome.ok && Boolean((panelOutcome.result as { closedInPanel?: unknown } | undefined)?.closedInPanel);
      }
      let shutdownCompleted = false;
      if (shutdownRequested) {
        try {
          await deps.backend.shutdown({ platform: target.platform, deviceId: target.deviceId }, signal);
          shutdownCompleted = true;
        } catch (error) {
          refuse("unavailable", error instanceof Error ? error.message : "Could not shut down the device.");
        }
      }
      tracked.delete(deviceKey(target.platform, target.deviceId));
      const result: McpBridgeDeviceCloseResult = {
        hostId: LOCAL_DEVICE_HOST_ID, deviceId: target.deviceId, platform: target.platform,
        closedInPanel, shutdownRequested, shutdownCompleted,
      };
      deps.log("[mcp-bridge] device.close");
      return result;
    }
  }
}
