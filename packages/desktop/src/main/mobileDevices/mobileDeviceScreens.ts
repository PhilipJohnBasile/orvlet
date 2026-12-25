/**
 * Device screen viewer (specs/device-tools.md "Device screen pane"): lists running simulators and
 * emulators, captures screens and sends the user's own taps, swipes and keys to a device. Main owns
 * only temporary stream/helper resources and input ordering, never task/session state. Every child
 * is behind the parent-death watchdog. Main never starts an adb server: without one, Android devices
 * are reported as unavailable.
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  androidScreenInputShellArgs,
  isAndroidEmulatorSerial,
  isIosSimulatorUdid,
  parseAdbDevices,
  parseEmulatorAvdName,
  parseSimctlDeviceList,
  type MobileDeviceScreenCapture,
  type MobileDeviceScreenCaptureRequest,
  type MobileDeviceScreenDevice,
  type MobileDeviceScreenInputResult,
  type MobileDeviceScreenList,
  type MobileDeviceScreenStreamEvent,
  type MobileDeviceScreenStreamResult,
  validateMobileDeviceScreenInput,
} from "@orvlet/shared/mobile-devices";
import {
  captureSimulatorScreenshot,
  detectMobileDeviceTools,
  isLoopbackPortListening,
  runMobileDeviceCommand,
  type MobileDeviceToolLocations,
} from "@orvlet/shared/mobile-devices-node";
import { createMobileDeviceScreenStreamManager } from "./mobileDeviceScreenStream.js";

const CAPTURE_TIMEOUT_MS = 10_000;
const CAPTURE_MAX_BYTES = 16 * 1024 * 1024;
const LIST_TIMEOUT_MS = 10_000;
/** A swipe lasts at most 3 s; the command gets that plus headroom. */
const INPUT_TIMEOUT_MS = 10_000;

export interface MobileDeviceScreensLogger {
  warn(message: string): void;
}

export interface MobileDeviceScreens {
  list(): Promise<MobileDeviceScreenList>;
  capture(request: MobileDeviceScreenCaptureRequest): Promise<MobileDeviceScreenCapture>;
  startStream(
    request: unknown,
    ownerId: number,
    onEvent: (event: MobileDeviceScreenStreamEvent) => void,
  ): Promise<MobileDeviceScreenStreamResult>;
  stopStream(streamId: unknown, ownerId: number): Promise<void>;
  /** Validates untrusted input and routes it to Android or the exact active iOS stream. */
  sendInput(request: unknown, ownerId?: number): Promise<MobileDeviceScreenInputResult>;
  dispose(): Promise<void>;
}

function supportedPlatform(): boolean {
  return process.platform === "darwin";
}

export function createMobileDeviceScreens(options: {
  logger?: MobileDeviceScreensLogger;
  detect?: () => Promise<MobileDeviceToolLocations>;
  viewerPath?: string;
  /** Test seam. */
  spawnViewer?: (file: string) => ChildProcessWithoutNullStreams;
} = {}): MobileDeviceScreens {
  let tools: Promise<MobileDeviceToolLocations> | undefined;
  const inFlight = new Map<string, Promise<MobileDeviceScreenCapture>>();
  const names = new Map<string, string>();
  const inputQueues = new Map<string, Promise<unknown>>();
  const getTools = () => (tools ??= (options.detect ?? (() => detectMobileDeviceTools()))());
  const streamManager = createMobileDeviceScreenStreamManager({
    viewerPath: options.viewerPath,
    spawnViewer: options.spawnViewer,
    getTools,
    listIos,
  });

  async function run(file: string, args: string[], maxStdoutBytes: number, timeoutMs: number) {
    return runMobileDeviceCommand(file, args, { timeoutMs, maxStdoutBytes });
  }

  async function listIos(found: MobileDeviceToolLocations): Promise<MobileDeviceScreenDevice[]> {
    if (!found.simctl) return [];
    const result = await run(found.simctl, ["list", "devices", "booted", "-j"], 4 * 1024 * 1024, LIST_TIMEOUT_MS);
    if (result.exitCode !== 0) {
      options.logger?.warn(`[mobile-devices] simctl list failed: ${result.stderr.trim().slice(-300)}`);
      return [];
    }
    return parseSimctlDeviceList(result.stdout.toString("utf8"))
      .filter((device) => device.state === "booted")
      .map((device) => ({ platform: "ios", id: device.id, name: device.name, available: true }));
  }

  async function avdName(found: MobileDeviceToolLocations, serial: string): Promise<string | undefined> {
    const known = names.get(serial);
    if (known) return known;
    const result = await run(found.adb!, ["-P", String(found.adbPort), "-s", serial, "emu", "avd", "name"], 64 * 1024, 5_000);
    const name = result.exitCode === 0 ? parseEmulatorAvdName(result.stdout.toString("utf8"))?.replace(/_/gu, " ") : undefined;
    if (name) names.set(serial, name);
    return name;
  }

  async function listAndroid(found: MobileDeviceToolLocations, notes: string[]): Promise<MobileDeviceScreenDevice[]> {
    if (!found.adb) return [];
    if (!(await isLoopbackPortListening(found.adbPort))) {
      notes.push("Android: no adb server is running, so emulators cannot be listed.");
      return [];
    }
    const result = await run(found.adb, ["-P", String(found.adbPort), "devices"], 256 * 1024, LIST_TIMEOUT_MS);
    if (result.exitCode !== 0) return [];
    const devices: MobileDeviceScreenDevice[] = [];
    for (const entry of parseAdbDevices(result.stdout.toString("utf8"))) {
      const ready = entry.state === "device";
      devices.push({
        platform: "android",
        id: entry.serial,
        name: (ready ? await avdName(found, entry.serial) : undefined) ?? entry.serial,
        available: ready,
        ...(ready ? {} : { reason: `The emulator is ${entry.state}.` }),
      });
    }
    return devices;
  }

  async function list(): Promise<MobileDeviceScreenList> {
    if (!supportedPlatform()) return { supported: false, devices: [], notes: [] };
    const found = await getTools();
    const notes: string[] = [];
    if (!found.simctl && process.platform === "darwin") notes.push("iOS: simctl (Xcode) was not found.");
    if (!found.adb) notes.push("Android: adb was not found.");
    const [ios, android] = await Promise.all([listIos(found), listAndroid(found, notes)]);
    return { supported: true, devices: [...ios, ...android], notes };
  }

  async function captureNow(request: MobileDeviceScreenCaptureRequest): Promise<MobileDeviceScreenCapture> {
    const found = await getTools();
    if (request.platform === "ios") {
      if (!found.simctl) return { ok: false, code: "not_available", message: "simctl was not found." };
      if (!isIosSimulatorUdid(request.deviceId)) return { ok: false, code: "invalid_request", message: "Not a simulator UDID." };
      const shot = await captureSimulatorScreenshot(found.simctl, request.deviceId, "jpeg", {
        timeoutMs: CAPTURE_TIMEOUT_MS,
        maxBytes: CAPTURE_MAX_BYTES,
      });
      if (!shot.ok) {
        const detail = shot.command?.timedOut
          ? "The capture timed out."
          : shot.command?.stderr.trim().slice(-500) || shot.message;
        return { ok: false, code: shot.code, message: detail || "The device is not running." };
      }
      return { ok: true, mimeType: "image/jpeg", data: shot.data.toString("base64"), capturedAt: Date.now() };
    }
    if (!found.adb) return { ok: false, code: "not_available", message: "adb was not found." };
    if (!isAndroidEmulatorSerial(request.deviceId)) return { ok: false, code: "invalid_request", message: "Not an emulator serial." };
    if (!(await isLoopbackPortListening(found.adbPort))) {
      return { ok: false, code: "adb_server_not_running", message: "No adb server is running." };
    }
    const result = await run(
      found.adb,
      ["-P", String(found.adbPort), "-s", request.deviceId, "exec-out", "screencap", "-p"],
      CAPTURE_MAX_BYTES,
      CAPTURE_TIMEOUT_MS,
    );
    if (result.exitCode !== 0 || result.stdout.length === 0) {
      const detail = result.timedOut ? "The capture timed out." : result.stderr.trim().slice(-500) || "The device is not running.";
      return { ok: false, code: "capture_failed", message: detail };
    }
    if (result.stdoutTruncated) return { ok: false, code: "capture_too_large", message: "The screen image is too large." };
    return { ok: true, mimeType: "image/png", data: result.stdout.toString("base64"), capturedAt: Date.now() };
  }

  function capture(request: MobileDeviceScreenCaptureRequest): Promise<MobileDeviceScreenCapture> {
    if (!supportedPlatform()) return Promise.resolve({ ok: false, code: "not_supported", message: "Not supported on this system." });
    // One capture per device at a time: a second window asking for the same device shares it.
    const key = `${request.platform}:${request.deviceId}`;
    const pending = inFlight.get(key);
    if (pending) return pending;
    const next = captureNow(request).finally(() => inFlight.delete(key));
    inFlight.set(key, next);
    return next;
  }

  const startStream = streamManager.startStream;
  const stopStream = streamManager.stopStream;

  async function sendInputNow(request: unknown): Promise<MobileDeviceScreenInputResult> {
    const validated = validateMobileDeviceScreenInput(request);
    if (!validated.ok) return validated;
    if (validated.request.platform !== "android") {
      return { ok: false, code: "invalid_request", message: "Android input must target an emulator." };
    }
    const found = await getTools();
    if (!found.adb) return { ok: false, code: "not_available", message: "adb was not found." };
    if (!(await isLoopbackPortListening(found.adbPort))) {
      return { ok: false, code: "adb_server_not_running", message: "No adb server is running." };
    }
    const { deviceId, input } = validated.request;
    const result = await run(
      found.adb,
      ["-P", String(found.adbPort), "-s", deviceId, "shell", ...androidScreenInputShellArgs(input)],
      64 * 1024,
      INPUT_TIMEOUT_MS,
    );
    if (result.exitCode !== 0) {
      const detail = result.timedOut ? "The input timed out." : result.stderr.trim().slice(-500) || "The device did not accept the input.";
      return { ok: false, code: "input_failed", message: detail };
    }
    return { ok: true };
  }

  function sendInput(request: unknown, ownerId?: number): Promise<MobileDeviceScreenInputResult> {
    if (!supportedPlatform()) return Promise.resolve({ ok: false, code: "not_supported", message: "Not supported on this system." });
    const validated = validateMobileDeviceScreenInput(request);
    if (!validated.ok) return Promise.resolve(validated);
    if (validated.request.platform === "ios") return streamManager.sendInput(validated.request, ownerId);

    const key = validated.request.deviceId;
    const previous = inputQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => sendInputNow(validated.request));
    inputQueues.set(key, next);
    void next.finally(() => {
      if (inputQueues.get(key) === next) inputQueues.delete(key);
    });
    return next;
  }

  async function dispose(): Promise<void> {
    await streamManager.dispose();
  }

  return { list, capture, startStream, stopStream, sendInput, dispose };
}
