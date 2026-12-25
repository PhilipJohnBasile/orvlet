// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Window-side MCP bridge handler for the Local Device Panel 4-tool toolkit
// (specs/device-tools.md, WS-2F): reports open device-screen side-pane tabs and visibly
// opens/closes a device tab bound to the target task and local workspace.
import { useEffect, useRef } from "react";
import {
  isMcpBridgeDeviceMethod,
  mcpBridgeError,
  type McpBridgeDeviceMethod,
  type McpBridgeError,
  type McpBridgeOpenDevicePanelEntry,
  type McpBridgeWindowRequest,
} from "@orvlet/shared";
import type { AgentManagerEntry, AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import {
  listOpenDeviceScreenTabs,
  requestCloseDeviceScreen,
  requestOpenDeviceScreen,
} from "@/lib/deviceScreenBridge.js";
import { findMcpBridgeProject, workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };

export function isDeviceBridgeWindowMethod(method: string): method is McpBridgeDeviceMethod {
  return isMcpBridgeDeviceMethod(method);
}

interface DeviceWindowScope {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  taskId: string;
}

function resolveLocalDeviceScope(
  params: { taskId?: string; workspace?: string },
  projects: readonly AgentManagerProjectInput[],
  entries: ReadonlyMap<string, AgentManagerEntry>,
): DeviceWindowScope | undefined {
  if (params.taskId) {
    const entry = entries.get(params.taskId);
    if (entry && !entry.remoteSessionId) {
      return {
        workspacePath: entry.workspacePath,
        ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
        workspaceKey: entry.workspaceIdentity?.trim() || entry.workspacePath,
        taskId: entry.taskId,
      };
    }
  }
  if (params.workspace) {
    const project = findMcpBridgeProject(projects, params.workspace);
    if (project && !project.endpointKey) {
      return {
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        workspaceKey: workspaceKeyOf(project),
        taskId: params.taskId ?? "__draft__",
      };
    }
  }
  const localProject = projects.find((project) => !project.endpointKey && !project.isNoProject) ?? projects.find((project) => !project.endpointKey);
  if (!localProject) return undefined;
  return {
    workspacePath: localProject.workspacePath,
    ...(localProject.workspaceIdentity ? { workspaceIdentity: localProject.workspaceIdentity } : {}),
    workspaceKey: workspaceKeyOf(localProject),
    taskId: params.taskId ?? "__draft__",
  };
}

export function answerDeviceBridgeWindowRequest(
  request: McpBridgeWindowRequest,
  projects: readonly AgentManagerProjectInput[],
  entries: ReadonlyMap<string, AgentManagerEntry>,
): Outcome {
  const params = (request.params ?? {}) as {
    platform?: "ios" | "android";
    deviceId?: string;
    name?: string;
    taskId?: string;
    workspace?: string;
  };
  switch (request.method) {
    case "device.list": {
      const tabs = listOpenDeviceScreenTabs({
        ...(params.workspace ? { workspaceKey: params.workspace } : {}),
        ...(params.taskId ? { taskId: params.taskId } : {}),
      });
      const openDevices: McpBridgeOpenDevicePanelEntry[] = tabs.map((tab) => ({
        platform: tab.platform,
        deviceId: tab.deviceId,
        ...(tab.name ? { name: tab.name } : {}),
        taskId: tab.taskId,
        workspace: tab.workspaceKey,
      }));
      return { ok: true, result: { openDevices } };
    }

    case "device.open": {
      if ((params.platform !== "ios" && params.platform !== "android") || !params.deviceId) {
        return { ok: false, error: mcpBridgeError("invalid_params", "Missing local device platform or deviceId.") };
      }
      const scope = resolveLocalDeviceScope(params, projects, entries);
      if (!scope) {
        return { ok: true, result: { openedInPanel: false } };
      }
      requestOpenDeviceScreen({
        workspacePath: scope.workspacePath,
        ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
        rootSessionId: scope.taskId,
        device: {
          platform: params.platform,
          id: params.deviceId,
          name: params.name?.trim() || params.deviceId,
        },
      });
      return { ok: true, result: { openedInPanel: true } };
    }

    case "device.close": {
      if ((params.platform !== "ios" && params.platform !== "android") || !params.deviceId) {
        return { ok: false, error: mcpBridgeError("invalid_params", "Missing local device platform or deviceId.") };
      }
      const scope = resolveLocalDeviceScope(params, projects, entries);
      if (!scope) {
        return { ok: true, result: { closedInPanel: false } };
      }
      requestCloseDeviceScreen({
        workspacePath: scope.workspacePath,
        ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
        platform: params.platform,
        deviceId: params.deviceId,
        ...(params.taskId ? { rootSessionId: params.taskId } : {}),
      });
      return { ok: true, result: { closedInPanel: true } };
    }

    default:
      return { ok: false, error: mcpBridgeError("invalid_request", "Unsupported window device bridge method.") };
  }
}

export function McpBridgeDeviceRequest({
  request,
  projects,
  entries,
  respond,
}: {
  request: McpBridgeWindowRequest;
  projects: readonly AgentManagerProjectInput[];
  entries: ReadonlyMap<string, AgentManagerEntry>;
  respond(outcome: Outcome): void;
}) {
  const handledRef = useRef(false);
  useEffect(() => {
    if (handledRef.current) return;
    handledRef.current = true;
    respond(answerDeviceBridgeWindowRequest(request, projects, entries));
  }, [entries, projects, request, respond]);
  return null;
}
