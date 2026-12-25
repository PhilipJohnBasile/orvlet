import type { PermissionMessage, PermissionPresentation, PermissionTarget } from "./permissionPresentationTypes.js";

/**
 * Prompts of the IosSimulator / AndroidEmulator tools (specs/device-tools.md "Approvals"): which
 * device, which action and its subject. The project option covers exactly that device.
 */
const ACTION_IDS: Record<string, string> = {
  boot: "permission.action.mobileDevice.boot",
  shutdown: "permission.action.mobileDevice.shutdown",
  install: "permission.action.mobileDevice.install",
  launch: "permission.action.mobileDevice.launch",
  terminate: "permission.action.mobileDevice.terminate",
  open_url: "permission.action.mobileDevice.openUrl",
  tap: "permission.action.mobileDevice.tap",
  swipe: "permission.action.mobileDevice.swipe",
  type: "permission.action.mobileDevice.type",
  key: "permission.action.mobileDevice.key",
};

function read(input: Record<string, unknown> | null, key: string): string | undefined {
  const value = input?.[key];
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function message(id: string, values?: Record<string, string | number>): PermissionMessage {
  return values ? { id, values } : { id };
}

function target(kind: PermissionTarget["kind"], labelId: string, value: string): PermissionTarget {
  return { kind, label: message(labelId), value: value.length > 300 ? `${value.slice(0, 299)}…` : value };
}

export function isMobileDeviceToolName(toolName: string | null | undefined): boolean {
  return toolName === "IosSimulator" || toolName === "AndroidEmulator";
}

export function describeMobileDeviceRequest(
  toolName: string,
  input: Record<string, unknown> | null,
): PermissionPresentation {
  const ios = toolName === "IosSimulator";
  const action = read(input, "action") ?? "";
  const avd = read(input, "avd");
  const device = !ios && action === "boot" && avd ? avd : read(input, "device");
  const targets: PermissionTarget[] = [];
  if (device) targets.push(target("app", ios ? "permission.target.simulator" : "permission.target.emulator", device));
  const appPath = read(input, "app_path");
  if (appPath) targets.push(target("file", "permission.target.file", appPath));
  const app = read(input, "bundle_id") ?? read(input, "package");
  if (app) targets.push(target("app", "permission.target.appId", app));
  const url = read(input, "url");
  if (url) targets.push(target("url", "permission.target.url", url));
  const text = read(input, "text");
  if (text) targets.push(target("text", "permission.target.text", text));
  const key = read(input, "key");
  if (key) targets.push(target("keys", "permission.target.keys", key));
  const x = read(input, "x");
  const y = read(input, "y");
  const values = { x: x ?? "?", y: y ?? "?", toX: read(input, "to_x") ?? "?", toY: read(input, "to_y") ?? "?" };
  return {
    category: "mobileDevice",
    action: message(ACTION_IDS[action] ?? "permission.action.mobileDevice.control", values),
    title: message(ios ? "permission.title.iosSimulator" : "permission.title.androidEmulator"),
    risk: message("permission.risk.mobileDevice"),
    targets: targets.slice(0, 3),
    ...(device ? { device } : {}),
  };
}
