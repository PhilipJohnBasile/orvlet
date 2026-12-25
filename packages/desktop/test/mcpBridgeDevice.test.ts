// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/desktop/test/mcpBridgeDevice.test.ts
// WS-2F (specs/device-tools.md): Local Device Panel MCP toolkit (`device.list`, `device.open`,
// `device.screenshot`, `device.close`), Main confirmation gates, local-only host enforcement,
// and shell-safe `AgentDeviceCommandBuilder`.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LOCAL_DEVICE_HOST_ID,
  mcpBridgeDeviceParamsSchemas,
} from "@orvlet/shared/mcp-bridge-device";
import {
  AgentDeviceCommandBuilder,
  AgentDeviceCommandError,
} from "../src/main/mobileDevices/agentDeviceShim.js";
import type { LocalDeviceBackend } from "../src/main/mobileDevices/localDeviceBackend.js";
import {
  handleDeviceBridgeMethod,
  type McpBridgeDeviceApproval,
  type McpBridgeDeviceDeps,
} from "../src/main/mcpBridge/mcpBridgeDevice.js";
import { McpBridgeRequestError } from "../src/main/mcpBridge/mcpBridgeServer.js";

const IOS_UDID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const ANDROID_SERIAL = "emulator-5554";
const TINY_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TINY_PNG_BASE64 = TINY_PNG.toString("base64");

test("AgentDeviceCommandBuilder detects local binaries honestly and builds shell-safe commands", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-agent-device-bin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binDirWithSpaces = join(dir, "my tools");
  await mkdir(binDirWithSpaces, { recursive: true });
  const binPath = join(binDirWithSpaces, "agent-device");
  await writeFile(binPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  await chmod(binPath, 0o755);

  const builder = new AgentDeviceCommandBuilder({ env: { PATH: binDirWithSpaces }, extraDirs: [] });
  const detected = await builder.detect();
  assert.equal(detected.available, true);
  assert.equal(detected.binary, binPath);

  const iosInvocation = await builder.build({
    platform: "ios",
    deviceId: IOS_UDID,
    sessionId: "task-123",
  });
  assert.equal(iosInvocation.available, true);
  assert.ok(iosInvocation.command.startsWith(`'${binPath}'`));
  assert.ok(iosInvocation.command.includes("--platform ios"));
  assert.ok(iosInvocation.command.includes(`--udid ${IOS_UDID}`));
  assert.ok(iosInvocation.command.includes("--session task-123"));

  const androidInvocation = await builder.build({
    platform: "android",
    deviceId: ANDROID_SERIAL,
  });
  assert.equal(androidInvocation.available, true);
  assert.ok(androidInvocation.command.includes("--platform android"));
  assert.ok(androidInvocation.command.includes(`--serial ${ANDROID_SERIAL}`));

  // Missing binary reports honestly without installing anything.
  const emptyDir = await mkdtemp(join(tmpdir(), "orvlet-agent-device-empty-"));
  t.after(() => rm(emptyDir, { recursive: true, force: true }));
  const missingBuilder = new AgentDeviceCommandBuilder({ env: { PATH: emptyDir }, extraDirs: [] });
  const missing = await missingBuilder.build({ platform: "ios", deviceId: IOS_UDID });
  assert.equal(missing.available, false);
  assert.ok(missing.note && /not installed on PATH/iu.test(missing.note));
  assert.ok(missing.command.startsWith("agent-device "));

  // Shell metacharacter injection and malformed identifiers are refused.
  for (const badId of [
    `${IOS_UDID}; rm -rf /`,
    "$(whoami)",
    "`id`",
    "emulator-5554\nwhoami",
    "bad'quote",
    "not-a-valid-id",
  ]) {
    await assert.rejects(
      builder.build({ platform: "ios", deviceId: badId }),
      (error: unknown) => error instanceof AgentDeviceCommandError,
    );
  }
  await assert.rejects(
    builder.build({ platform: "ios", deviceId: IOS_UDID, sessionId: "bad;session" }),
    (error: unknown) => error instanceof AgentDeviceCommandError,
  );
});

test("shared device schemas reject non-local SSH hosts and shell-unsafe deviceIds", () => {
  assert.equal(mcpBridgeDeviceParamsSchemas["device.list"].safeParse({ hostId: LOCAL_DEVICE_HOST_ID }).success, true);
  assert.equal(mcpBridgeDeviceParamsSchemas["device.list"].safeParse({ hostId: "ssh:mac-mini" }).success, false);
  assert.equal(mcpBridgeDeviceParamsSchemas["device.open"].safeParse({ hostId: "remote-1", platform: "ios" }).success, false);
  assert.equal(
    mcpBridgeDeviceParamsSchemas["device.open"].safeParse({
      hostId: "local",
      platform: "ios",
      deviceId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE; echo pwned",
    }).success,
    false,
  );
});

function createFakeDeviceDeps(options: { allowApproval?: () => boolean } = {}) {
  const relayed: Array<{ windowId: number; method: string; params: unknown }> = [];
  const approvals: McpBridgeDeviceApproval[] = [];
  const booted = new Set<string>();
  const shutdownCalls: string[] = [];
  const openTabs: Array<{ platform: "ios" | "android"; deviceId: string; name?: string; taskId?: string; workspace?: string }> = [];
  const openedDevices = new Map<string, { platform: "ios" | "android"; deviceId: string; name: string }>();

  const backend: LocalDeviceBackend = {
    discover: async () => ({
      supported: true,
      capabilities: { ios: true, android: true, agentDeviceAvailable: true },
      devices: [
        {
          platform: "ios",
          deviceId: IOS_UDID,
          name: "iPhone 16 Pro",
          detail: "iOS 18.2",
          state: booted.has(IOS_UDID) ? "booted" : "shutdown",
        },
        {
          platform: "android",
          deviceId: ANDROID_SERIAL,
          name: "Pixel 9",
          state: booted.has(ANDROID_SERIAL) ? "booted" : "shutdown",
        },
      ],
      notes: [],
    }),
    boot: async (target) => {
      const alreadyRunning = booted.has(target.deviceId);
      booted.add(target.deviceId);
      return {
        platform: target.platform,
        deviceId: target.deviceId,
        name: target.platform === "ios" ? "iPhone 16 Pro" : "Pixel 9",
        alreadyRunning,
      };
    },
    screenshot: async () => ({
      png: TINY_PNG,
      width: 1170,
      height: 2532,
      capturedAt: 1_700_000_000_000,
      dataBase64: TINY_PNG_BASE64,
    }),
    shutdown: async (target) => {
      shutdownCalls.push(target.deviceId);
      booted.delete(target.deviceId);
    },
    buildAgentDeviceCommand: async (target) => ({
      command: `agent-device --platform ${target.platform} ${target.platform === "ios" ? "--udid" : "--serial"} ${target.deviceId}`,
      argv: ["agent-device", "--platform", target.platform, target.platform === "ios" ? "--udid" : "--serial", target.deviceId],
      binary: "agent-device",
      available: true,
      source: "agent-device",
    }),
    dispose: async () => undefined,
  };

  const deps: McpBridgeDeviceDeps = {
    relay: {
      windows: () => [9],
      ask: async (windowId, method, params) => {
        relayed.push({ windowId, method, params });
        if (method === "device.list") {
          return { ok: true, result: { openDevices: [...openTabs] } };
        }
        if (method === "device.open") {
          const p = params as { platform: "ios" | "android"; deviceId: string; name?: string; taskId?: string; workspace?: string };
          openTabs.push(p);
          return { ok: true, result: { openedInPanel: true } };
        }
        if (method === "device.close") {
          const p = params as { deviceId: string };
          const index = openTabs.findIndex((t) => t.deviceId === p.deviceId);
          if (index >= 0) openTabs.splice(index, 1);
          return { ok: true, result: { closedInPanel: true } };
        }
        return { ok: true, result: {} };
      },
    },
    workspaces: async () => [
      { windowId: 9, workspace: { name: "Orvlet", workspace: "/work/orvlet", remote: false, noProject: false } },
    ],
    backend,
    openedDevices,
    confirmDevice: async (_windowId, request) => {
      approvals.push(request);
      return options.allowApproval ? options.allowApproval() : true;
    },
    log: () => undefined,
  };

  return { deps, relayed, approvals, shutdownCalls, openedDevices };
}

test("Main device bridge enforces approvals, local-only host, panel binding, screenshot, and shutdown", async () => {
  let allow = true;
  const { deps, approvals, shutdownCalls } = createFakeDeviceDeps({ allowApproval: () => allow });
  const client = { name: "Agent", version: "1.0" };
  const signal = new AbortController().signal;

  // 1. device.list is read-only and requires no confirmation.
  const listed = (await handleDeviceBridgeMethod(deps, "device.list", {}, client, signal)) as {
    hostId: string;
    devices: Array<{ deviceId: string }>;
    openDevices: unknown[];
  };
  assert.equal(listed.hostId, "local");
  assert.equal(listed.devices.length, 2);
  assert.equal(listed.openDevices.length, 0);
  assert.equal(approvals.length, 0);

  // 2. device.screenshot refuses before device_open.
  await assert.rejects(
    handleDeviceBridgeMethod(deps, "device.screenshot", { platform: "ios", deviceId: IOS_UDID }, client, signal),
    (error: unknown) => error instanceof McpBridgeRequestError && error.error.code === "not_found",
  );

  // 3. Declined device.open confirmation refuses without booting or opening panel.
  allow = false;
  await assert.rejects(
    handleDeviceBridgeMethod(
      deps,
      "device.open",
      { platform: "ios", deviceId: IOS_UDID, viaAgent: true },
      client,
      signal,
    ),
    (error: unknown) => error instanceof McpBridgeRequestError && error.error.code === "refused",
  );
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]!.action, "open");

  // 4. Approved device.open boots simulator, binds Device panel, and returns pinned agent-device CLI.
  allow = true;
  const opened = (await handleDeviceBridgeMethod(
    deps,
    "device.open",
    { platform: "ios", deviceId: IOS_UDID, viaAgent: true, taskId: "task-1" },
    client,
    signal,
  )) as {
    hostId: string;
    deviceId: string;
    openedInPanel: boolean;
    agentDeviceCommand: string;
    agentDeviceAvailable: boolean;
  };
  assert.equal(opened.hostId, "local");
  assert.equal(opened.deviceId, IOS_UDID);
  assert.equal(opened.openedInPanel, true);
  assert.equal(opened.agentDeviceAvailable, true);
  assert.ok(opened.agentDeviceCommand.includes(IOS_UDID));

  // 5. device.screenshot succeeds read-only with no extra confirmation prompt.
  const approvalCountBeforeShot = approvals.length;
  const shot = (await handleDeviceBridgeMethod(
    deps,
    "device.screenshot",
    { platform: "ios", deviceId: IOS_UDID },
    client,
    signal,
  )) as { mimeType: string; dataBase64?: string; byteLength: number };
  assert.equal(approvals.length, approvalCountBeforeShot);
  assert.equal(shot.mimeType, "image/png");
  assert.equal(shot.dataBase64, TINY_PNG_BASE64);
  assert.equal(shot.byteLength, 8);

  // 6. device.close with shutdown:true requires confirmation; declining refuses shutdown.
  allow = false;
  await assert.rejects(
    handleDeviceBridgeMethod(
      deps,
      "device.close",
      { platform: "ios", deviceId: IOS_UDID, shutdown: true, viaAgent: true },
      client,
      signal,
    ),
    (error: unknown) => error instanceof McpBridgeRequestError && error.error.code === "refused",
  );
  assert.equal(shutdownCalls.length, 0);

  // 7. Approving device.close with shutdown:true detaches panel and shuts down the device.
  allow = true;
  const closed = (await handleDeviceBridgeMethod(
    deps,
    "device.close",
    { platform: "ios", deviceId: IOS_UDID, shutdown: true, viaAgent: true },
    client,
    signal,
  )) as { closedInPanel: boolean; shutdownRequested: boolean; shutdownCompleted: boolean };
  assert.equal(closed.closedInPanel, true);
  assert.equal(closed.shutdownRequested, true);
  assert.equal(closed.shutdownCompleted, true);
  assert.deepEqual(shutdownCalls, [IOS_UDID]);
});
