/**
 * iOS Simulator and Android Emulator device tools (specs/device-tools.md): names, validation,
 * parsers for `simctl` / `adb` / `emulator` output, device shell quoting, permission rule content
 * and the device screen offer. No Node imports; the process side is `mobile-devices-node.ts`.
 */

import { isAndroidEmulatorSerial, isIosSimulatorUdid } from "./mobile-device-primitives.js";
import type { MobileDevicePlatform } from "./mobile-device-primitives.js";
export { ANDROID_KEY_EVENTS, isAndroidEmulatorSerial, isIosSimulatorUdid } from "./mobile-device-primitives.js";
export type { MobileDevicePlatform } from "./mobile-device-primitives.js";
export * from "./mobile-device-screen.js";

export const IOS_SIMULATOR_TOOL_NAME = "IosSimulator";
export const ANDROID_EMULATOR_TOOL_NAME = "AndroidEmulator";

export const MOBILE_DEVICE_ACTIONS = [
  "list",
  "boot",
  "shutdown",
  "install",
  "launch",
  "terminate",
  "open_url",
  "screenshot",
  "tap",
  "swipe",
  "type",
  "key",
  "logs",
] as const;
export type MobileDeviceAction = (typeof MOBILE_DEVICE_ACTIONS)[number];

/** Actions that only read: no approval, allowed in plan mode. */
export const MOBILE_DEVICE_READ_ACTIONS: ReadonlySet<MobileDeviceAction> = new Set<MobileDeviceAction>([
  "list",
  "screenshot",
  "logs",
]);

/** Successful actions after which the window offers the device screen pane. */
export const MOBILE_DEVICE_OFFER_ACTIONS: ReadonlySet<MobileDeviceAction> = new Set<MobileDeviceAction>([
  "boot",
  "launch",
  "install",
]);

export function mobileDeviceToolPlatform(toolName: string): MobileDevicePlatform | undefined {
  if (toolName === IOS_SIMULATOR_TOOL_NAME) return "ios";
  if (toolName === ANDROID_EMULATOR_TOOL_NAME) return "android";
  return undefined;
}

export function mobileDeviceToolName(platform: MobileDevicePlatform): string {
  return platform === "ios" ? IOS_SIMULATOR_TOOL_NAME : ANDROID_EMULATOR_TOOL_NAME;
}

// ── Validation ──

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/u;
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/u;
const ANDROID_ACTIVITY = /^\.?[A-Za-z][A-Za-z0-9_$]*(?:\.[A-Za-z0-9_$]+)*$/u;
const AVD_NAME = /^[A-Za-z0-9._-]{1,128}$/u;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/u;

export function isIosBundleId(value: string): boolean {
  return BUNDLE_ID.test(value);
}

export function isAndroidPackageName(value: string): boolean {
  return value.length <= 255 && ANDROID_PACKAGE.test(value);
}

/** An activity class: fully qualified or starting with "." (relative to the package). */
export function isAndroidActivityName(value: string): boolean {
  return value.length <= 255 && ANDROID_ACTIVITY.test(value);
}

export function isAndroidAvdName(value: string): boolean {
  return AVD_NAME.test(value);
}

/** A URL with a scheme and no whitespace (deep links such as `myapp://item/1` included). */
export function isMobileDeviceUrl(value: string): boolean {
  return value.length <= 4_096 && URL_SCHEME.test(value);
}

// ── Device shell quoting (adb shell joins its arguments into one device shell command) ──

/** Quotes one argument for the device's POSIX shell. */
export function quoteForDeviceShell(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

/**
 * `input text` splits on real spaces and turns `%s` into a space, so spaces are sent as `%s`
 * (a literal "%s" in the text is therefore typed as a space). The result is quoted for the device
 * shell, so the text never runs as a device shell command.
 */
export function encodeAndroidInputText(text: string): string {
  return quoteForDeviceShell(text.replace(/ /gu, "%s"));
}

// ── Parsers ──

export type MobileDeviceState = "booted" | "shutdown" | "booting" | "offline" | "unknown";

export interface MobileDeviceInfo {
  platform: MobileDevicePlatform;
  /** Simulator UDID or emulator serial. For an Android AVD that is not running, `avd:<name>`. */
  id: string;
  name: string;
  state: MobileDeviceState;
  /** iOS runtime ("iOS 18.2") or Android AVD name. */
  detail?: string;
  /** iOS device type identifier (used to find the screen scale). */
  deviceTypeIdentifier?: string;
  avd?: string;
}

function runtimeLabel(runtimeKey: string): string {
  // com.apple.CoreSimulator.SimRuntime.iOS-18-2 -> iOS 18.2
  const last = runtimeKey.split(".").pop() ?? runtimeKey;
  const [os, ...version] = last.split("-");
  return version.length > 0 ? `${os} ${version.join(".")}` : last;
}

function simulatorState(value: unknown): MobileDeviceState {
  if (value === "Booted") return "booted";
  if (value === "Shutdown") return "shutdown";
  if (value === "Booting" || value === "Shutting Down") return "booting";
  return "unknown";
}

/** Parses `simctl list devices [available] -j`. Invalid JSON yields an empty list. */
export function parseSimctlDeviceList(json: string): MobileDeviceInfo[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const devices = (parsed as { devices?: Record<string, unknown> } | null)?.devices;
  if (!devices || typeof devices !== "object") return [];
  const result: MobileDeviceInfo[] = [];
  for (const [runtime, list] of Object.entries(devices)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const device = item as Record<string, unknown>;
      if (typeof device.udid !== "string" || typeof device.name !== "string") continue;
      if (device.isAvailable === false) continue;
      result.push({
        platform: "ios",
        id: device.udid,
        name: device.name,
        state: simulatorState(device.state),
        detail: runtimeLabel(runtime),
        ...(typeof device.deviceTypeIdentifier === "string"
          ? { deviceTypeIdentifier: device.deviceTypeIdentifier }
          : {}),
      });
    }
  }
  return result;
}

/** Parses `simctl list devicetypes -j` into identifier -> bundle path. */
export function parseSimctlDeviceTypes(json: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const parsed = JSON.parse(json) as { devicetypes?: Array<Record<string, unknown>> };
    for (const type of parsed.devicetypes ?? []) {
      if (typeof type.identifier === "string" && typeof type.bundlePath === "string") {
        map.set(type.identifier, type.bundlePath);
      }
    }
  } catch {
    // Unreadable list: no scale information.
  }
  return map;
}

export interface AdbDeviceEntry {
  serial: string;
  /** "device", "offline", "unauthorized", … */
  state: string;
  model?: string;
}

/** Parses `adb devices -l`. Only emulator serials are returned. */
export function parseAdbDevices(text: string): AdbDeviceEntry[] {
  const result: AdbDeviceEntry[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^(\S+)\s+(\S+)(.*)$/u.exec(line.trim());
    if (!match || !isAndroidEmulatorSerial(match[1]!)) continue;
    const model = /\bmodel:(\S+)/u.exec(match[3] ?? "")?.[1];
    result.push({ serial: match[1]!, state: match[2]!, ...(model ? { model: model.replace(/_/gu, " ") } : {}) });
  }
  return result;
}

/** Parses `emulator -list-avds` (one name per line; emulator diagnostics are skipped). */
export function parseEmulatorAvdList(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && isAndroidAvdName(line));
}

/** Parses the reply of `adb emu avd name` ("Pixel_8\r\nOK"). */
export function parseEmulatorAvdName(text: string): string | undefined {
  const first = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && line !== "OK");
  return first && isAndroidAvdName(first) ? first : undefined;
}

/** Reads the PNG header's size, or undefined when the bytes are not a PNG. */
export function readPngSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 24) return undefined;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

// ── Permission rule content ──

/**
 * The device a control action acts on, as stored in an "always allow" rule: the UDID (iOS), the
 * serial (Android) or `avd:<name>` for an Android boot. Undefined for read actions or bad input.
 */
export function mobileDeviceRuleContent(platform: MobileDevicePlatform, input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  const action = record.action;
  if (typeof action !== "string" || MOBILE_DEVICE_READ_ACTIONS.has(action as MobileDeviceAction)) return undefined;
  if (platform === "android" && action === "boot") {
    return typeof record.avd === "string" && isAndroidAvdName(record.avd.trim()) ? `avd:${record.avd.trim()}` : undefined;
  }
  const device = typeof record.device === "string" ? record.device.trim() : "";
  if (platform === "ios") return isIosSimulatorUdid(device) ? device.toUpperCase() : undefined;
  return isAndroidEmulatorSerial(device) ? device : undefined;
}

export function normalizeMobileDeviceRuleContent(value: string): string {
  const trimmed = value.trim();
  return isIosSimulatorUdid(trimmed) ? trimmed.toUpperCase() : trimmed;
}

// ── Result line and the device screen offer ──

/** The line every control result carries so clients can name the device (`Device: <name> (<id>)`). */
export function formatMobileDeviceResultLine(name: string, id: string): string {
  const safeName = name.replace(/[\r\n"\\]+/gu, " ").replace(/\s+/gu, " ").trim() || id;
  return `Device: ${safeName} (${id})`;
}

const DEVICE_LINE =
  /Device: ([^\n"\\]+) \(([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}|emulator-\d{4,5})\)/u;

export function parseMobileDeviceResultLine(text: string): { name: string; id: string } | undefined {
  const match = DEVICE_LINE.exec(text);
  return match ? { name: match[1]!.trim(), id: match[2]! } : undefined;
}

export interface MobileDeviceOfferCandidate {
  toolName: string;
  status: string;
  input?: unknown;
  outputText?: string;
  /** Epoch milliseconds or ISO time when the call ended. */
  endedAt?: number | string;
}

export interface MobileDeviceOffer {
  platform: MobileDevicePlatform;
  deviceId: string;
  deviceName: string;
}

/** Calls that ended longer ago than this are history and never offered. */
export const MOBILE_DEVICE_OFFER_MAX_AGE_MS = 60_000;

/**
 * The device screen offer for a finished tool call (specs/device-tools.md "Offer"), or undefined.
 * Only successful `boot`, `launch` and `install` calls that ended recently qualify.
 */
export function detectMobileDeviceOffer(
  call: MobileDeviceOfferCandidate,
  now: number = Date.now(),
): MobileDeviceOffer | undefined {
  const platform = mobileDeviceToolPlatform(call.toolName);
  if (!platform || call.status !== "success") return undefined;
  const action = (call.input as { action?: unknown } | null | undefined)?.action;
  if (typeof action !== "string" || !MOBILE_DEVICE_OFFER_ACTIONS.has(action as MobileDeviceAction)) return undefined;
  const ended = typeof call.endedAt === "string" ? Date.parse(call.endedAt) : call.endedAt;
  if (typeof ended !== "number" || !Number.isFinite(ended) || now - ended > MOBILE_DEVICE_OFFER_MAX_AGE_MS) {
    return undefined;
  }
  const line = call.outputText ? parseMobileDeviceResultLine(call.outputText) : undefined;
  if (!line) return undefined;
  const valid = platform === "ios" ? isIosSimulatorUdid(line.id) : isAndroidEmulatorSerial(line.id);
  if (!valid) return undefined;
  return { platform, deviceId: platform === "ios" ? line.id.toUpperCase() : line.id, deviceName: line.name };
}

export * from "./mobile-device-screen.js";
