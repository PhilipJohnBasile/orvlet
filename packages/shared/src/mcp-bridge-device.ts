// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// MCP bridge schemas for the Local Device Panel 4-tool toolkit (specs/device-tools.md, WS-2F):
// device_list, device_open, device_screenshot, device_close.
// Scope: Local macOS host ONLY (iOS Simulator + Android Emulator). Remote SSH hosts are explicitly refused.
import { z } from "zod";
import {
  isAndroidAvdName,
  isAndroidEmulatorSerial,
  isIosSimulatorUdid,
} from "./mobile-devices.js";

export const LOCAL_DEVICE_HOST_ID = "local" as const;
export const MCP_BRIDGE_DEVICE_MAX_DEVICES = 128;
export const MCP_BRIDGE_DEVICE_MAX_INLINE_BASE64_BYTES = 512 * 1024;
export const MCP_BRIDGE_DEVICE_MAX_NOTES = 16;

const SHELL_UNSAFE_PATTERN = /[\0\r\n\t;&|$`<>'"\\*?[\]{}()!~]/u;

export const mcpBridgeDevicePlatformSchema = z.enum(["ios", "android"]);
export type McpBridgeDevicePlatform = z.infer<typeof mcpBridgeDevicePlatformSchema>;

export const mcpBridgeDeviceStateSchema = z.enum(["booted", "shutdown", "booting", "offline", "unknown"]);
export type McpBridgeDeviceState = z.infer<typeof mcpBridgeDeviceStateSchema>;

/** Rejects any non-local hostId so SSH remote device hosts remain explicitly out of MCP scope. */
export const mcpBridgeDeviceHostIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .superRefine((value, ctx) => {
    if (value !== LOCAL_DEVICE_HOST_ID) {
      ctx.addIssue({
        code: "custom",
        message: `Only the local macOS device host ("${LOCAL_DEVICE_HOST_ID}") is supported; remote SSH device host "${value}" is out of scope.`,
      });
    }
  });

/** Strict identifier validation for a local simulator UDID, emulator serial, or Android AVD target. */
export function isValidLocalDeviceIdentifier(
  deviceId: string,
  platform?: McpBridgeDevicePlatform,
): boolean {
  const trimmed = deviceId.trim();
  if (!trimmed || trimmed.length > 160 || SHELL_UNSAFE_PATTERN.test(trimmed)) return false;
  if (platform === "ios") return isIosSimulatorUdid(trimmed);
  if (platform === "android") {
    if (isAndroidEmulatorSerial(trimmed)) return true;
    const avd = trimmed.startsWith("avd:") ? trimmed.slice(4) : trimmed;
    return isAndroidAvdName(avd);
  }
  if (isIosSimulatorUdid(trimmed) || isAndroidEmulatorSerial(trimmed)) return true;
  if (trimmed.startsWith("avd:")) return isAndroidAvdName(trimmed.slice(4));
  return isAndroidAvdName(trimmed);
}

const idText = z.string().trim().min(1).max(512);
const workspaceKeyText = z.string().trim().min(1).max(4096);
const viaAgent = z.boolean().optional();

const rawDeviceIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine((value) => !SHELL_UNSAFE_PATTERN.test(value), {
    message: "deviceId contains forbidden shell or control characters.",
  });

function refineDeviceTarget(
  value: { deviceId?: string; platform?: McpBridgeDevicePlatform },
  ctx: z.RefinementCtx,
): void {
  if (value.deviceId !== undefined && !isValidLocalDeviceIdentifier(value.deviceId, value.platform)) {
    ctx.addIssue({
      code: "custom",
      path: ["deviceId"],
      message:
        value.platform === "ios"
          ? "iOS deviceId must be a simulator UDID from device_list."
          : value.platform === "android"
            ? "Android deviceId must be an emulator serial (emulator-<port>) or AVD name from device_list."
            : "deviceId must be a valid local simulator UDID, emulator serial, or Android AVD name.",
    });
  }
}

export const mcpBridgeDeviceParamsSchemas = {
  "device.list": z
    .object({
      hostId: mcpBridgeDeviceHostIdSchema.optional(),
      taskId: idText.optional(),
      workspace: workspaceKeyText.optional(),
    })
    .strict(),
  "device.open": z
    .object({
      hostId: mcpBridgeDeviceHostIdSchema.optional(),
      deviceId: rawDeviceIdSchema.optional(),
      platform: mcpBridgeDevicePlatformSchema.optional(),
      taskId: idText.optional(),
      workspace: workspaceKeyText.optional(),
      viaAgent,
    })
    .strict()
    .superRefine(refineDeviceTarget),
  "device.screenshot": z
    .object({
      hostId: mcpBridgeDeviceHostIdSchema.optional(),
      deviceId: rawDeviceIdSchema.optional(),
      platform: mcpBridgeDevicePlatformSchema.optional(),
      taskId: idText.optional(),
      workspace: workspaceKeyText.optional(),
    })
    .strict()
    .superRefine(refineDeviceTarget),
  "device.close": z
    .object({
      hostId: mcpBridgeDeviceHostIdSchema.optional(),
      deviceId: rawDeviceIdSchema.optional(),
      platform: mcpBridgeDevicePlatformSchema.optional(),
      shutdown: z.boolean().optional(),
      taskId: idText.optional(),
      workspace: workspaceKeyText.optional(),
      viaAgent,
    })
    .strict()
    .superRefine(refineDeviceTarget),
} as const;

export const mcpBridgeOpenDevicePanelEntrySchema = z
  .object({
    platform: mcpBridgeDevicePlatformSchema,
    deviceId: z.string().min(1).max(160),
    name: z.string().max(200).optional(),
    taskId: z.string().max(512).optional(),
    workspace: z.string().max(4096).optional(),
  })
  .strict();
export type McpBridgeOpenDevicePanelEntry = z.infer<typeof mcpBridgeOpenDevicePanelEntrySchema>;

export const mcpBridgeDeviceEntrySchema = z
  .object({
    hostId: z.literal(LOCAL_DEVICE_HOST_ID),
    platform: mcpBridgeDevicePlatformSchema,
    deviceId: z.string().min(1).max(160),
    name: z.string().min(1).max(200),
    state: mcpBridgeDeviceStateSchema,
    detail: z.string().max(200).optional(),
    avd: z.string().max(128).optional(),
    openInPanel: z.boolean(),
  })
  .strict();
export type McpBridgeDeviceEntry = z.infer<typeof mcpBridgeDeviceEntrySchema>;

export const mcpBridgeDeviceResultSchemas = {
  "device.list": z
    .object({
      hostId: z.literal(LOCAL_DEVICE_HOST_ID),
      supported: z.boolean(),
      capabilities: z
        .object({
          ios: z.boolean(),
          android: z.boolean(),
          iosInput: z.enum(["axe", "idb"]).optional(),
          agentDeviceAvailable: z.boolean(),
        })
        .strict(),
      devices: z.array(mcpBridgeDeviceEntrySchema).max(MCP_BRIDGE_DEVICE_MAX_DEVICES),
      openDevices: z.array(mcpBridgeOpenDevicePanelEntrySchema).max(MCP_BRIDGE_DEVICE_MAX_DEVICES),
      notes: z.array(z.string().max(500)).max(MCP_BRIDGE_DEVICE_MAX_NOTES),
    })
    .strict(),
  "device.open": z
    .object({
      hostId: z.literal(LOCAL_DEVICE_HOST_ID),
      deviceId: z.string().min(1).max(160),
      platform: mcpBridgeDevicePlatformSchema,
      name: z.string().min(1).max(200),
      state: z.literal("booted"),
      openedInPanel: z.boolean(),
      agentDeviceCommand: z.string().min(1).max(2048),
      agentDeviceAvailable: z.boolean(),
      note: z.string().max(500).optional(),
    })
    .strict(),
  "device.screenshot": z
    .object({
      hostId: z.literal(LOCAL_DEVICE_HOST_ID),
      deviceId: z.string().min(1).max(160),
      platform: mcpBridgeDevicePlatformSchema,
      mimeType: z.literal("image/png"),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      byteLength: z.number().int().nonnegative(),
      dataBase64: z.string().max(MCP_BRIDGE_DEVICE_MAX_INLINE_BASE64_BYTES).optional(),
      filePath: z.string().min(1).max(4096).optional(),
      capturedAt: z.number().int().nonnegative(),
    })
    .strict(),
  "device.close": z
    .object({
      hostId: z.literal(LOCAL_DEVICE_HOST_ID),
      deviceId: z.string().min(1).max(160),
      platform: mcpBridgeDevicePlatformSchema,
      closedInPanel: z.boolean(),
      shutdownRequested: z.boolean(),
      shutdownCompleted: z.boolean(),
    })
    .strict(),
} as const;

export type McpBridgeDeviceMethod = keyof typeof mcpBridgeDeviceParamsSchemas;
export type McpBridgeDeviceListResult = z.infer<(typeof mcpBridgeDeviceResultSchemas)["device.list"]>;
export type McpBridgeDeviceOpenResult = z.infer<(typeof mcpBridgeDeviceResultSchemas)["device.open"]>;
export type McpBridgeDeviceScreenshotResult = z.infer<(typeof mcpBridgeDeviceResultSchemas)["device.screenshot"]>;
export type McpBridgeDeviceCloseResult = z.infer<(typeof mcpBridgeDeviceResultSchemas)["device.close"]>;

const DEVICE_METHODS = new Set<string>(Object.keys(mcpBridgeDeviceParamsSchemas));

export function isMcpBridgeDeviceMethod(method: string): method is McpBridgeDeviceMethod {
  return DEVICE_METHODS.has(method);
}
