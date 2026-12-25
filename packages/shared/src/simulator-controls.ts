/**
 * iOS Simulator device controls and capture (specs/ios-simulator-stream.md, "Device controls and
 * capture", row 1802): the pure contract and rules shared by Main, preload and the device pane.
 */
import { isIosBundleId } from "./mobile-devices.js";
import { isIosSimulatorUdid } from "./mobile-device-primitives.js";
import {
  SIMULATOR_APPEARANCES,
  SIMULATOR_PERMISSION_ACTIONS,
  SIMULATOR_PERMISSION_SERVICES,
  SIMULATOR_TEXT_SIZES,
  type SimulatorAppearance,
  type SimulatorPermissionAction,
  type SimulatorPermissionService,
  type SimulatorTextSize,
  type SimulatorToolsState,
} from "./simulator-tools.js";

export const SIMULATOR_BUTTONS = ["home", "home_double", "lock", "volume_up", "volume_down"] as const;
export type SimulatorButton = (typeof SIMULATOR_BUTTONS)[number];
export const SIMULATOR_ROTATIONS = ["left", "right"] as const;
export type SimulatorRotation = (typeof SIMULATOR_ROTATIONS)[number];

export type SimulatorBootState = "booted" | "booting" | "shutdown" | "unknown";

export interface SimulatorMenuEntry {
  udid: string;
  name: string;
  /** "iOS 18.2" */
  osVersion: string;
  state: SimulatorBootState;
}

export type SimulatorMenuResult =
  | { ok: true; devices: SimulatorMenuEntry[] }
  | { ok: false; code: string; message: string };

/** `folder` is an absolute folder the user chose; without it captures go inside the workspace. */
export type SimulatorControlRequest =
  | { kind: "button"; udid: string; button: SimulatorButton }
  | { kind: "rotate"; udid: string; direction: SimulatorRotation }
  | { kind: "screenshot"; udid: string; workspacePath: string; folder?: string }
  | { kind: "record-start"; udid: string; workspacePath: string; folder?: string }
  | { kind: "record-stop"; udid: string }
  /** Tools drawer (row 3166): read the device's values, or change one and read it back. */
  | { kind: "tools-read"; udid: string; bundleId?: string }
  | { kind: "tools-appearance"; udid: string; value: SimulatorAppearance }
  | { kind: "tools-text-size"; udid: string; value: SimulatorTextSize }
  /** Row 3166 location: read the point the device reports, or set one and read it back. */
  | { kind: "tools-location-read"; udid: string }
  | { kind: "tools-location-set"; udid: string; latitude: number; longitude: number }
  | { kind: "tools-permission"; udid: string; bundleId: string; service: SimulatorPermissionService; action: SimulatorPermissionAction };

export type SimulatorControlResult =
  | { ok: true; path?: string; tools?: SimulatorToolsState; location?: { latitude: number; longitude: number } | null }
  | { ok: false; code: string; message: string };

const MAX_PATH_LENGTH = 4096;

function cleanPath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_LENGTH) return undefined;
  if (value.includes("\0") || !value.startsWith("/")) return undefined;
  if (value.split("/").some((part) => part === "..")) return undefined;
  return value.replace(/\/+$/u, "") || undefined;
}

export function validateSimulatorControlRequest(
  value: unknown,
): { ok: true; request: SimulatorControlRequest } | { ok: false; code: "invalid_request"; message: string } {
  const fail = (message: string) => ({ ok: false as const, code: "invalid_request" as const, message });
  if (typeof value !== "object" || value === null) return fail("The request is not an object.");
  const record = value as Record<string, unknown>;
  if (typeof record.udid !== "string" || !isIosSimulatorUdid(record.udid)) return fail("Not a simulator UDID.");
  const udid = record.udid.toUpperCase();
  switch (record.kind) {
    case "button":
      return (SIMULATOR_BUTTONS as readonly unknown[]).includes(record.button)
        ? { ok: true, request: { kind: "button", udid, button: record.button as SimulatorButton } }
        : fail("Unknown simulator button.");
    case "rotate":
      return (SIMULATOR_ROTATIONS as readonly unknown[]).includes(record.direction)
        ? { ok: true, request: { kind: "rotate", udid, direction: record.direction as SimulatorRotation } }
        : fail("Unknown rotation.");
    case "record-stop":
      return { ok: true, request: { kind: "record-stop", udid } };
    case "tools-read": {
      if (record.bundleId !== undefined && (typeof record.bundleId !== "string" || !isIosBundleId(record.bundleId))) return fail("Not a bundle identifier.");
      return { ok: true, request: { kind: "tools-read", udid, ...(typeof record.bundleId === "string" ? { bundleId: record.bundleId } : {}) } };
    }
    case "tools-appearance":
      return (SIMULATOR_APPEARANCES as readonly unknown[]).includes(record.value)
        ? { ok: true, request: { kind: "tools-appearance", udid, value: record.value as SimulatorAppearance } }
        : fail("Choose light or dark.");
    case "tools-text-size":
      return (SIMULATOR_TEXT_SIZES as readonly unknown[]).includes(record.value)
        ? { ok: true, request: { kind: "tools-text-size", udid, value: record.value as SimulatorTextSize } }
        : fail("Unknown text size.");
    case "tools-location-read":
      return { ok: true, request: { kind: "tools-location-read", udid } };
    case "tools-location-set":
      return typeof record.latitude === "number" && typeof record.longitude === "number" && Math.abs(record.latitude) <= 90 && Math.abs(record.longitude) <= 180
        ? { ok: true, request: { kind: "tools-location-set", udid, latitude: record.latitude, longitude: record.longitude } }
        : fail("Latitude must be between -90 and 90 and longitude between -180 and 180.");
    case "tools-permission":
      return typeof record.bundleId === "string" &&
        isIosBundleId(record.bundleId) &&
        Object.hasOwn(SIMULATOR_PERMISSION_SERVICES, String(record.service)) &&
        (SIMULATOR_PERMISSION_ACTIONS as readonly unknown[]).includes(record.action)
        ? { ok: true, request: { kind: "tools-permission", udid, bundleId: record.bundleId, service: record.service as SimulatorPermissionService, action: record.action as SimulatorPermissionAction } }
        : fail("Unknown permission request.");
    case "screenshot":
    case "record-start": {
      const workspacePath = cleanPath(record.workspacePath);
      if (!workspacePath) return fail("The workspace path must be absolute.");
      let folder: string | undefined;
      if (record.folder !== undefined) {
        folder = cleanPath(record.folder);
        if (!folder) return fail("The folder must be an absolute path.");
      }
      return { ok: true, request: { kind: record.kind, udid, workspacePath, ...(folder ? { folder } : {}) } };
    }
    default:
      return fail("Unknown simulator control.");
  }
}

/** Where captures go inside a workspace when the user chose no folder. */
export const SIMULATOR_CAPTURE_WORKSPACE_DIR = ".orvlet/simulator-captures";

export function simulatorCaptureDirectory(request: { workspacePath: string; folder?: string }): string {
  return request.folder ?? `${request.workspacePath}/${SIMULATOR_CAPTURE_WORKSPACE_DIR}`;
}

/** `Simulator-iPhone-16-2026-10-29-14-03-09.png`; the name is reduced to safe characters. */
export function simulatorCaptureFileName(deviceName: string, at: Date, kind: "screenshot" | "recording"): string {
  const safe = deviceName.normalize("NFKD").replace(/[^A-Za-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40) || "device";
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
  return `Simulator-${safe}-${stamp}.${kind === "screenshot" ? "png" : "mov"}`;
}

function simulatorState(value: unknown): SimulatorBootState {
  if (value === "Booted") return "booted";
  if (value === "Shutdown") return "shutdown";
  if (value === "Booting" || value === "Shutting Down") return "booting";
  return "unknown";
}

function osVersionLabel(runtimeKey: string): string {
  // com.apple.CoreSimulator.SimRuntime.iOS-18-2 -> iOS 18.2
  const [os, ...version] = (runtimeKey.split(".").pop() ?? runtimeKey).split("-");
  return version.length > 0 ? `${os} ${version.join(".")}` : (os ?? runtimeKey);
}

/** Parses `simctl list devices -j` for iOS devices; booted devices first, then by name. */
export function parseSimulatorMenu(json: string): SimulatorMenuEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const devices = (parsed as { devices?: Record<string, unknown> } | null)?.devices;
  if (!devices || typeof devices !== "object") return [];
  const entries: SimulatorMenuEntry[] = [];
  for (const [runtime, list] of Object.entries(devices)) {
    if (!runtime.includes("SimRuntime.iOS-") || !Array.isArray(list)) continue;
    for (const item of list) {
      const device = item as Record<string, unknown>;
      if (typeof device.udid !== "string" || typeof device.name !== "string" || device.isAvailable === false) continue;
      if (!isIosSimulatorUdid(device.udid)) continue;
      entries.push({ udid: device.udid.toUpperCase(), name: device.name, osVersion: osVersionLabel(runtime), state: simulatorState(device.state) });
    }
  }
  const rank = (state: SimulatorBootState) => (state === "booted" ? 0 : state === "booting" ? 1 : 2);
  return entries.sort((a, b) => rank(a.state) - rank(b.state) || a.name.localeCompare(b.name) || a.udid.localeCompare(b.udid));
}

export const SIMULATOR_FRAME_RATES = [5, 10, 15] as const;
export const SIMULATOR_RESOLUTIONS = [640, 960, 1280] as const;

export interface SimulatorDisplaySettings {
  /** Frames per second shown at most; the stream itself never exceeds 15. */
  frameRate: (typeof SIMULATOR_FRAME_RATES)[number];
  /** Longest edge, in pixels, the pane shows. */
  resolution: (typeof SIMULATOR_RESOLUTIONS)[number];
}

export const DEFAULT_SIMULATOR_DISPLAY_SETTINGS: SimulatorDisplaySettings = { frameRate: 15, resolution: 1280 };

export function normalizeSimulatorDisplaySettings(value: unknown): SimulatorDisplaySettings {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const frameRate = SIMULATOR_FRAME_RATES.find((rate) => rate === record.frameRate) ?? DEFAULT_SIMULATOR_DISPLAY_SETTINGS.frameRate;
  const resolution = SIMULATOR_RESOLUTIONS.find((edge) => edge === record.resolution) ?? DEFAULT_SIMULATOR_DISPLAY_SETTINGS.resolution;
  return { frameRate, resolution };
}

/**
 * Whether a frame arriving at `now` is shown, given when the last shown frame arrived. The default
 * of 15 shows every frame: the stream already delivers at most 15 per second.
 */
export function shouldShowSimulatorFrame(settings: SimulatorDisplaySettings, lastShownAt: number | undefined, now: number): boolean {
  if (settings.frameRate >= 15 || lastShownAt === undefined) return true;
  return now - lastShownAt >= 1000 / settings.frameRate - 1;
}

/** Image box that keeps the aspect ratio with the long edge at most `resolution`. */
export function simulatorDisplaySize(settings: SimulatorDisplaySettings, width: number, height: number): { width: number; height: number } {
  const longEdge = Math.max(width, height);
  if (!(longEdge > 0) || longEdge <= settings.resolution) return { width, height };
  const scale = settings.resolution / longEdge;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

const ACTIVE_TOOL_STATUSES: ReadonlySet<string> = new Set(["running"]);

/** Whether `udid` is the device a running IosSimulator tool call targets (the agent-driving badge). */
export function agentDrivesSimulator(
  calls: ReadonlyArray<{ toolName: string; status: string; input?: unknown }>,
  udid: string,
): boolean {
  const wanted = udid.toUpperCase();
  return calls.some((call) => {
    if (call.toolName !== "IosSimulator" || !ACTIVE_TOOL_STATUSES.has(call.status)) return false;
    const input = call.input as { device?: unknown; udid?: unknown } | undefined;
    const target = typeof input?.device === "string" ? input.device : typeof input?.udid === "string" ? input.udid : undefined;
    // A call without a named device drives the booted one.
    return target === undefined || target.toUpperCase() === wanted;
  });
}
