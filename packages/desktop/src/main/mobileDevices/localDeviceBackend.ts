// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local macOS simulator/emulator operations for the MCP Device Panel toolkit
// (specs/device-tools.md, WS-2F). Main owns native processes; never installs tools or touches SSH hosts.
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isAndroidAvdName,
  isAndroidEmulatorSerial,
  isIosSimulatorUdid,
  parseAdbDevices,
  parseEmulatorAvdList,
  parseEmulatorAvdName,
  parseSimctlDeviceList,
  readPngSize,
  type MobileDeviceInfo,
  type MobileDevicePlatform,
} from "@orvlet/shared/mobile-devices";
import {
  captureSimulatorScreenshot,
  detectMobileDeviceTools,
  isLoopbackPortListening,
  runMobileDeviceCommand,
  startMobileLongLivedProcess,
  type MobileDeviceToolLocations,
  type MobileLongLivedProcess,
} from "@orvlet/shared/mobile-devices-node";
import {
  MCP_BRIDGE_DEVICE_MAX_INLINE_BASE64_BYTES,
  type McpBridgeDeviceState,
} from "@orvlet/shared/mcp-bridge-device";
import { AgentDeviceCommandBuilder, type AgentDeviceBuiltCommand } from "./agentDeviceShim.js";

const LIST_TIMEOUT_MS = 10_000;
const BOOT_TIMEOUT_MS = 180_000;
const SHUTDOWN_TIMEOUT_MS = 60_000;
const SCREENSHOT_TIMEOUT_MS = 15_000;
const SCREENSHOT_MAX_BYTES = 16 * 1024 * 1024;
const FIRST_CONSOLE_PORT = 5554;
const LAST_CONSOLE_PORT = 5682;

export interface LocalDeviceDiscoveredItem {
  readonly platform: MobileDevicePlatform;
  readonly deviceId: string;
  readonly name: string;
  readonly state: McpBridgeDeviceState;
  readonly detail?: string;
  readonly avd?: string;
}

export interface LocalDeviceDiscovery {
  readonly supported: boolean;
  readonly capabilities: {
    readonly ios: boolean;
    readonly android: boolean;
    readonly iosInput?: "axe" | "idb";
    readonly agentDeviceAvailable: boolean;
  };
  readonly devices: LocalDeviceDiscoveredItem[];
  readonly notes: string[];
}

export interface LocalDeviceBootResult {
  readonly platform: MobileDevicePlatform;
  readonly deviceId: string;
  readonly name: string;
  readonly alreadyRunning: boolean;
}

export interface LocalDeviceScreenshotData {
  readonly png: Buffer;
  readonly width?: number;
  readonly height?: number;
  readonly capturedAt: number;
  readonly filePath?: string;
  readonly dataBase64?: string;
}

export interface LocalDeviceBackend {
  discover(signal?: AbortSignal): Promise<LocalDeviceDiscovery>;
  boot(
    target: { platform: MobileDevicePlatform; deviceId: string; avd?: string },
    signal?: AbortSignal,
  ): Promise<LocalDeviceBootResult>;
  screenshot(
    target: { platform: MobileDevicePlatform; deviceId: string },
    signal?: AbortSignal,
  ): Promise<LocalDeviceScreenshotData>;
  shutdown(
    target: { platform: MobileDevicePlatform; deviceId: string },
    signal?: AbortSignal,
  ): Promise<void>;
  buildAgentDeviceCommand(target: {
    platform: MobileDevicePlatform;
    deviceId: string;
    sessionId?: string;
  }): Promise<AgentDeviceBuiltCommand>;
  dispose(): Promise<void>;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function freeEmulatorPort(used: ReadonlySet<number>): Promise<number | undefined> {
  for (let port = FIRST_CONSOLE_PORT; port <= LAST_CONSOLE_PORT; port += 2) {
    if (used.has(port)) continue;
    if ((await isLoopbackPortListening(port, 200)) || (await isLoopbackPortListening(port + 1, 200))) continue;
    return port;
  }
  return undefined;
}

async function persistBoundedScreenshot(
  deviceId: string,
  png: Buffer,
  dir: string,
): Promise<{ dataBase64?: string; filePath?: string }> {
  const base64 = png.toString("base64");
  if (Buffer.byteLength(base64, "utf8") <= MCP_BRIDGE_DEVICE_MAX_INLINE_BASE64_BYTES) {
    return { dataBase64: base64 };
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const safeId = deviceId.replace(/[^A-Za-z0-9_-]+/gu, "_").slice(0, 64);
  const filePath = join(dir, `orvlet-device-${safeId}-${Date.now()}.png`);
  await writeFile(filePath, png, { mode: 0o600 });
  return { filePath };
}

export function createLocalDeviceBackend(options: {
  detectTools?: () => Promise<MobileDeviceToolLocations>;
  commandBuilder?: AgentDeviceCommandBuilder;
  screenshotDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
} = {}): LocalDeviceBackend {
  const detectTools = options.detectTools ?? (() => detectMobileDeviceTools());
  const commandBuilder = options.commandBuilder ?? new AgentDeviceCommandBuilder({ env: options.env });
  const screenshotDir = options.screenshotDir ?? join(tmpdir(), "orvlet-mcp-device-shots");
  const hostPlatform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const managedEmulators = new Map<string, MobileLongLivedProcess>();

  async function listIos(tools: MobileDeviceToolLocations, signal?: AbortSignal): Promise<MobileDeviceInfo[]> {
    if (!tools.simctl) return [];
    const res = await runMobileDeviceCommand(tools.simctl, ["list", "devices", "available", "-j"], {
      timeoutMs: LIST_TIMEOUT_MS,
      maxStdoutBytes: 8 * 1024 * 1024,
      ...(signal ? { signal } : {}),
      env,
    });
    if (res.exitCode !== 0) return [];
    return parseSimctlDeviceList(res.stdout.toString("utf8"));
  }

  async function listAndroid(
    tools: MobileDeviceToolLocations,
    notes: string[],
    signal?: AbortSignal,
  ): Promise<LocalDeviceDiscoveredItem[]> {
    const items: LocalDeviceDiscoveredItem[] = [];
    const runningAvds = new Set<string>();
    if (tools.adb) {
      if (await isLoopbackPortListening(tools.adbPort)) {
        const res = await runMobileDeviceCommand(tools.adb, ["-P", String(tools.adbPort), "devices", "-l"], {
          timeoutMs: LIST_TIMEOUT_MS,
          maxStdoutBytes: 256 * 1024,
          ...(signal ? { signal } : {}),
          env,
        });
        if (res.exitCode === 0) {
          for (const entry of parseAdbDevices(res.stdout.toString("utf8"))) {
            const avdRes = entry.state === "device"
              ? await runMobileDeviceCommand(
                  tools.adb,
                  ["-P", String(tools.adbPort), "-s", entry.serial, "emu", "avd", "name"],
                  { timeoutMs: 5_000, maxStdoutBytes: 64 * 1024, ...(signal ? { signal } : {}), env },
                )
              : undefined;
            const avd = avdRes?.exitCode === 0 ? parseEmulatorAvdName(avdRes.stdout.toString("utf8")) : undefined;
            if (avd) runningAvds.add(avd);
            items.push({
              platform: "android",
              deviceId: entry.serial,
              name: avd?.replace(/_/gu, " ") ?? entry.model ?? entry.serial,
              state: entry.state === "device" ? "booted" : entry.state === "offline" ? "offline" : "unknown",
              ...(avd ? { avd, detail: `avd=${avd}` } : {}),
            });
          }
        }
      } else {
        notes.push("Android: no adb server is currently listening; running emulators are not listed until booted.");
      }
    }
    if (tools.emulator) {
      const avdList = await runMobileDeviceCommand(tools.emulator, ["-list-avds"], {
        timeoutMs: LIST_TIMEOUT_MS,
        maxStdoutBytes: 256 * 1024,
        ...(signal ? { signal } : {}),
        env,
      });
      if (avdList.exitCode === 0) {
        for (const avd of parseEmulatorAvdList(avdList.stdout.toString("utf8"))) {
          if (runningAvds.has(avd)) continue;
          items.push({
            platform: "android",
            deviceId: `avd:${avd}`,
            name: avd.replace(/_/gu, " "),
            state: "shutdown",
            avd,
            detail: `avd=${avd}`,
          });
        }
      }
    }
    return items;
  }

  return {
    async discover(signal) {
      if (hostPlatform !== "darwin") {
        return {
          supported: false,
          capabilities: { ios: false, android: false, agentDeviceAvailable: false },
          devices: [],
          notes: ["Local Device Panel MCP tools are supported on macOS only."],
        };
      }
      const [tools, agentDevice] = await Promise.all([detectTools(), commandBuilder.detect()]);
      const notes: string[] = [];
      if (!tools.simctl) notes.push("iOS: simctl (Xcode) was not found.");
      if (!tools.adb) notes.push("Android: adb was not found.");
      const [iosRaw, android] = await Promise.all([listIos(tools, signal), listAndroid(tools, notes, signal)]);
      const ios: LocalDeviceDiscoveredItem[] = iosRaw.map((d) => ({
        platform: "ios",
        deviceId: d.id,
        name: d.name,
        state: d.state,
        ...(d.detail ? { detail: d.detail } : {}),
      }));
      return {
        supported: Boolean(tools.simctl || tools.adb || tools.emulator),
        capabilities: {
          ios: Boolean(tools.simctl),
          android: Boolean(tools.adb || tools.emulator),
          ...(tools.iosInput ? { iosInput: tools.iosInput.kind } : {}),
          agentDeviceAvailable: agentDevice.available,
        },
        devices: [...ios, ...android],
        notes,
      };
    },

    async boot(target, signal) {
      const tools = await detectTools();
      if (target.platform === "ios") {
        if (!tools.simctl) throw new Error("simctl (Xcode) was not found on this Mac.");
        if (!isIosSimulatorUdid(target.deviceId)) throw new Error("Invalid iOS simulator UDID.");
        const before = (await listIos(tools, signal)).find((d) => d.id.toUpperCase() === target.deviceId.toUpperCase());
        if (!before) throw new Error(`No available iOS simulator has UDID ${target.deviceId}.`);
        const res = await runMobileDeviceCommand(tools.simctl, ["bootstatus", before.id, "-b"], {
          timeoutMs: BOOT_TIMEOUT_MS,
          maxStdoutBytes: 256 * 1024,
          ...(signal ? { signal } : {}),
          env,
        });
        if (res.exitCode !== 0) {
          throw new Error(res.stderr.trim().slice(-300) || `Could not boot iOS simulator ${before.name}.`);
        }
        return { platform: "ios", deviceId: before.id, name: before.name, alreadyRunning: before.state === "booted" };
      }

      if (!tools.adb) throw new Error("Android adb was not found on this Mac.");
      if (isAndroidEmulatorSerial(target.deviceId)) {
        return { platform: "android", deviceId: target.deviceId, name: target.avd?.replace(/_/gu, " ") ?? target.deviceId, alreadyRunning: true };
      }
      const avd = target.avd ?? (target.deviceId.startsWith("avd:") ? target.deviceId.slice(4) : target.deviceId);
      if (!isAndroidAvdName(avd)) throw new Error("Invalid Android AVD name.");
      if (!tools.emulator) throw new Error("Android emulator binary was not found on this Mac.");
      const running = await listAndroid(tools, [], signal);
      const already = running.find((d) => d.avd === avd && d.state === "booted" && isAndroidEmulatorSerial(d.deviceId));
      if (already) return { platform: "android", deviceId: already.deviceId, name: already.name, alreadyRunning: true };
      const usedPorts = new Set(
        running
          .filter((d) => isAndroidEmulatorSerial(d.deviceId))
          .map((d) => Number.parseInt(d.deviceId.slice("emulator-".length), 10)),
      );
      const port = await freeEmulatorPort(usedPorts);
      if (port === undefined) throw new Error("No free Android emulator console port is available.");
      const serial = `emulator-${port}`;
      const child = startMobileLongLivedProcess(tools.emulator, ["-avd", avd, "-port", String(port), "-no-boot-anim"], {
        env: { ...env, ANDROID_ADB_SERVER_PORT: String(tools.adbPort) },
      });
      managedEmulators.set(serial, child);
      const deadline = Date.now() + BOOT_TIMEOUT_MS;
      while (Date.now() < deadline && !signal?.aborted) {
        if (!child.isRunning()) {
          managedEmulators.delete(serial);
          throw new Error(`Android emulator exited while booting: ${child.output().trim().slice(-300)}`);
        }
        const prop = await runMobileDeviceCommand(
          tools.adb,
          ["-P", String(tools.adbPort), "-s", serial, "shell", "getprop", "sys.boot_completed"],
          { timeoutMs: 5_000, maxStdoutBytes: 1024, ...(signal ? { signal } : {}), env },
        );
        if (prop.exitCode === 0 && prop.stdout.toString("utf8").trim() === "1") {
          return { platform: "android", deviceId: serial, name: avd.replace(/_/gu, " "), alreadyRunning: false };
        }
        await sleep(500, signal);
      }
      await child.stop().catch(() => undefined);
      managedEmulators.delete(serial);
      throw new Error(`Timed out waiting for Android emulator ${avd} to boot.`);
    },

    async screenshot(target, signal) {
      const tools = await detectTools();
      let png: Buffer;
      if (target.platform === "ios") {
        if (!tools.simctl) throw new Error("simctl (Xcode) was not found.");
        if (!isIosSimulatorUdid(target.deviceId)) throw new Error("Invalid iOS simulator UDID.");
        const shot = await captureSimulatorScreenshot(tools.simctl, target.deviceId, "png", {
          timeoutMs: SCREENSHOT_TIMEOUT_MS,
          maxBytes: SCREENSHOT_MAX_BYTES,
          ...(signal ? { signal } : {}),
          env,
        });
        if (!shot.ok) throw new Error(shot.message);
        png = shot.data;
      } else {
        if (!tools.adb) throw new Error("Android adb was not found.");
        if (!isAndroidEmulatorSerial(target.deviceId)) throw new Error("Invalid Android emulator serial.");
        const res = await runMobileDeviceCommand(
          tools.adb,
          ["-P", String(tools.adbPort), "-s", target.deviceId, "exec-out", "screencap", "-p"],
          { timeoutMs: SCREENSHOT_TIMEOUT_MS, maxStdoutBytes: SCREENSHOT_MAX_BYTES, ...(signal ? { signal } : {}), env },
        );
        if (res.exitCode !== 0 || res.stdout.length === 0) {
          throw new Error(res.stderr.trim().slice(-300) || "Android emulator screenshot failed.");
        }
        if (res.stdoutTruncated) throw new Error("The screenshot exceeds the maximum capture size.");
        png = res.stdout;
      }
      const dims = readPngSize(png);
      const delivery = await persistBoundedScreenshot(target.deviceId, png, screenshotDir);
      return {
        png,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        capturedAt: Date.now(),
        ...delivery,
      };
    },

    async shutdown(target, signal) {
      const tools = await detectTools();
      if (target.platform === "ios") {
        if (!tools.simctl) throw new Error("simctl (Xcode) was not found.");
        if (!isIosSimulatorUdid(target.deviceId)) throw new Error("Invalid iOS simulator UDID.");
        const res = await runMobileDeviceCommand(tools.simctl, ["shutdown", target.deviceId], {
          timeoutMs: SHUTDOWN_TIMEOUT_MS,
          maxStdoutBytes: 64 * 1024,
          ...(signal ? { signal } : {}),
          env,
        });
        if (res.exitCode !== 0 && !/current state: Shutdown/iu.test(res.stderr)) {
          throw new Error(res.stderr.trim().slice(-300) || `simctl shutdown failed (${res.exitCode}).`);
        }
        return;
      }
      if (!isAndroidEmulatorSerial(target.deviceId)) throw new Error("Invalid Android emulator serial.");
      if (tools.adb) {
        await runMobileDeviceCommand(tools.adb, ["-P", String(tools.adbPort), "-s", target.deviceId, "emu", "kill"], {
          timeoutMs: 15_000,
          maxStdoutBytes: 64 * 1024,
          ...(signal ? { signal } : {}),
          env,
        });
      }
      const owned = managedEmulators.get(target.deviceId);
      if (owned) {
        managedEmulators.delete(target.deviceId);
        await owned.stop().catch(() => undefined);
      }
    },

    buildAgentDeviceCommand: (target) => commandBuilder.build(target),

    async dispose() {
      const active = [...managedEmulators.values()];
      managedEmulators.clear();
      await Promise.all(active.map((child) => child.stop().catch(() => undefined)));
    },
  };
}
