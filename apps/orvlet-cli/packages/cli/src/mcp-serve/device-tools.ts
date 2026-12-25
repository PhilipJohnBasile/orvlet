// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// 4-tool Local Device Panel MCP toolkit for `orvlet mcp serve` (specs/device-tools.md, WS-2F):
// device_list, device_open, device_screenshot, device_close.
// Local macOS host ONLY; every mutating call passes `viaAgent: true` so Main enforces confirmation.
import { readFile } from "node:fs/promises";
import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import {
  LOCAL_DEVICE_HOST_ID,
  isValidLocalDeviceIdentifier,
  mcpBridgeDeviceHostIdSchema,
  mcpBridgeDevicePlatformSchema,
  mcpBridgeParamsSchemas,
  type McpBridgeClientInfo,
  type McpBridgeMethod,
  type McpBridgeParams,
  type McpBridgeResult,
} from "@orvlet/shared/mcp-bridge";
import { z } from "zod";

type Bridge = <M extends McpBridgeMethod>(
  method: M,
  params: McpBridgeParams<M>,
  client: McpBridgeClientInfo,
) => Promise<McpBridgeResult<M>>;

const MAX_TOOL_IMAGE_BYTES = 16 * 1024 * 1024;

const hostIdProperty = {
  type: "string",
  enum: [LOCAL_DEVICE_HOST_ID],
  description: `Optional device host id. Only "${LOCAL_DEVICE_HOST_ID}" (this Mac) is supported; remote SSH device hosts are out of scope.`,
};

const platformProperty = {
  type: "string",
  enum: ["ios", "android"],
  description: "Device platform on this Mac: ios (iOS Simulator) or android (Android Emulator).",
};

const deviceIdProperty = {
  type: "string",
  minLength: 1,
  maxLength: 160,
  description: "Local simulator UDID, emulator serial (emulator-<port>), or Android AVD id from device_list.",
} as const;

const scopeProperties = {
  taskId: { type: "string", minLength: 1, maxLength: 512, description: "Optional task/thread id owning the Device panel." },
  workspace: { type: "string", minLength: 1, maxLength: 4096, description: "Optional workspace key owning the Device panel." },
} as const;

const TOOL_DEVICE_LIST: Tool = {
  name: "device_list",
  title: "List local devices",
  description:
    "List local macOS iOS Simulators and Android Emulators, what this Mac can run, and which devices are currently open in the Device panel. Call before device_open when you do not know a deviceId.",
  inputSchema: {
    type: "object",
    properties: {
      hostId: hostIdProperty,
      ...scopeProperties,
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const TOOL_DEVICE_OPEN: Tool = {
  name: "device_open",
  title: "Open local device",
  description:
    "Open a local iOS Simulator or Android Emulator in Orvlet's Device panel, booting it if needed after user confirmation in Orvlet. Returns a pinned, shell-safe agent-device CLI command bound to that device.",
  inputSchema: {
    type: "object",
    properties: {
      hostId: hostIdProperty,
      deviceId: deviceIdProperty,
      platform: platformProperty,
      ...scopeProperties,
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};

const TOOL_DEVICE_SCREENSHOT: Tool = {
  name: "device_screenshot",
  title: "Screenshot open local device",
  description:
    "Capture a PNG screenshot of an open local simulator or emulator screen (read-only). Call device_open first.",
  inputSchema: {
    type: "object",
    properties: {
      hostId: hostIdProperty,
      deviceId: deviceIdProperty,
      platform: platformProperty,
      ...scopeProperties,
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const TOOL_DEVICE_CLOSE: Tool = {
  name: "device_close",
  title: "Close local device",
  description:
    "Detach a local simulator or emulator from Orvlet's Device panel. Pass shutdown=true to also shut down the simulator or emulator (asks the user to confirm in Orvlet).",
  inputSchema: {
    type: "object",
    properties: {
      hostId: hostIdProperty,
      deviceId: deviceIdProperty,
      platform: platformProperty,
      shutdown: { type: "boolean", default: false, description: "Also shut down the local simulator or emulator." },
      ...scopeProperties,
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
};

export const DEVICE_TOOLS: Tool[] = [
  TOOL_DEVICE_LIST,
  TOOL_DEVICE_OPEN,
  TOOL_DEVICE_SCREENSHOT,
  TOOL_DEVICE_CLOSE,
];

const deviceTargetInputShape = {
  hostId: mcpBridgeDeviceHostIdSchema.optional(),
  deviceId: z.string().trim().min(1).max(160).optional(),
  platform: mcpBridgeDevicePlatformSchema.optional(),
  taskId: z.string().trim().min(1).max(512).optional(),
  workspace: z.string().trim().min(1).max(4096).optional(),
};

const refineTarget = (
  value: { deviceId?: string; platform?: "ios" | "android" },
  ctx: z.RefinementCtx,
) => {
  if (value.deviceId !== undefined && !isValidLocalDeviceIdentifier(value.deviceId, value.platform)) {
    ctx.addIssue({
      code: "custom",
      path: ["deviceId"],
      message: "Invalid or shell-unsafe local deviceId for the specified platform.",
    });
  }
};

export const deviceInputSchemas = {
  device_list: mcpBridgeParamsSchemas["device.list"],
  device_open: z.object(deviceTargetInputShape).strict().superRefine(refineTarget),
  device_screenshot: mcpBridgeParamsSchemas["device.screenshot"],
  device_close: z
    .object({ ...deviceTargetInputShape, shutdown: z.boolean().optional() })
    .strict()
    .superRefine(refineTarget),
} as const;

export type DeviceToolName = keyof typeof deviceInputSchemas;

export function isDeviceToolName(name: string): name is DeviceToolName {
  return Object.hasOwn(deviceInputSchemas, name);
}

function jsonCallResult(value: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value as Record<string, unknown>,
  };
}

export async function runDeviceTool(
  name: DeviceToolName,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: Bridge,
): Promise<CallToolResult> {
  switch (name) {
    case "device_list": {
      const args = input as z.infer<(typeof deviceInputSchemas)["device_list"]>;
      return jsonCallResult(await bridge("device.list", mcpBridgeParamsSchemas["device.list"].parse(args), client));
    }
    case "device_open": {
      const args = input as z.infer<(typeof deviceInputSchemas)["device_open"]>;
      return jsonCallResult(
        await bridge("device.open", mcpBridgeParamsSchemas["device.open"].parse({ ...args, viaAgent: true }), client),
      );
    }
    case "device_screenshot": {
      const args = input as z.infer<(typeof deviceInputSchemas)["device_screenshot"]>;
      const shot = await bridge("device.screenshot", mcpBridgeParamsSchemas["device.screenshot"].parse(args), client);
      let imageBase64 = shot.dataBase64;
      if (!imageBase64 && shot.filePath) {
        try {
          const bytes = await readFile(shot.filePath);
          if (bytes.byteLength > 0 && bytes.byteLength <= MAX_TOOL_IMAGE_BYTES) {
            imageBase64 = bytes.toString("base64");
          }
        } catch {
          // Keep metadata/filePath fallback if the temporary file is unavailable.
        }
      }
      const summary = {
        hostId: shot.hostId,
        deviceId: shot.deviceId,
        platform: shot.platform,
        mimeType: shot.mimeType,
        ...(shot.width !== undefined ? { width: shot.width } : {}),
        ...(shot.height !== undefined ? { height: shot.height } : {}),
        byteLength: shot.byteLength,
        ...(shot.filePath ? { filePath: shot.filePath } : {}),
        capturedAt: shot.capturedAt,
      };
      return {
        content: [
          ...(imageBase64 ? [{ type: "image" as const, data: imageBase64, mimeType: "image/png" as const }] : []),
          { type: "text", text: JSON.stringify(summary, null, 2) },
        ],
        structuredContent: summary,
      };
    }
    case "device_close": {
      const args = input as z.infer<(typeof deviceInputSchemas)["device_close"]>;
      return jsonCallResult(
        await bridge("device.close", mcpBridgeParamsSchemas["device.close"].parse({ ...args, viaAgent: true }), client),
      );
    }
  }
}
