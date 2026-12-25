/**
 * Simulator Tools drawer (row 3166, specs/ios-simulator-stream.md, "Tools drawer"): light/dark, text size and
 * per-app permissions of the open device, each shown as the value read back from the device after a change.
 * Pure contract and parsers shared by Main and the device pane. Location has no read-back through simctl, so
 * a probe app reports what CoreLocation says on the device (an unsupported control is hidden, never faked).
 */
export const SIMULATOR_APPEARANCES = ["light", "dark"] as const;
export type SimulatorAppearance = (typeof SIMULATOR_APPEARANCES)[number];

export const SIMULATOR_TEXT_SIZES = [
  "extra-small",
  "small",
  "medium",
  "large",
  "extra-large",
  "extra-extra-large",
  "extra-extra-extra-large",
  "accessibility-medium",
  "accessibility-large",
  "accessibility-extra-large",
  "accessibility-extra-extra-large",
  "accessibility-extra-extra-extra-large",
] as const;
export type SimulatorTextSize = (typeof SIMULATOR_TEXT_SIZES)[number];

/** simctl privacy services the device records in its permission database, with the record name. */
export const SIMULATOR_PERMISSION_SERVICES = {
  calendar: "kTCCServiceCalendar",
  contacts: "kTCCServiceAddressBook",
  photos: "kTCCServicePhotos",
  "photos-add": "kTCCServicePhotosAdd",
  "media-library": "kTCCServiceMediaLibrary",
  microphone: "kTCCServiceMicrophone",
  motion: "kTCCServiceMotion",
  reminders: "kTCCServiceReminders",
  siri: "kTCCServiceSiri",
} as const;
export type SimulatorPermissionService = keyof typeof SIMULATOR_PERMISSION_SERVICES;
export const SIMULATOR_PERMISSION_ACTIONS = ["grant", "revoke", "reset"] as const;
export type SimulatorPermissionAction = (typeof SIMULATOR_PERMISSION_ACTIONS)[number];
export type SimulatorPermissionState = "allowed" | "denied" | "ask";

export interface SimulatorToolsApp {
  bundleId: string;
  name: string;
}

export interface SimulatorToolsState {
  /** Null when the device does not report it (the control is hidden). */
  appearance: SimulatorAppearance | null;
  textSize: SimulatorTextSize | null;
  apps: SimulatorToolsApp[];
  /** Permission state of the chosen app, read from the device; services the device lacks are absent. */
  permissions: Partial<Record<SimulatorPermissionService, SimulatorPermissionState>>;
  bundleId: string | null;
}

/** `simctl ui <udid> appearance` prints light, dark, unsupported or unknown. */
export function parseAppearance(output: string): SimulatorAppearance | null {
  const value = output.trim().toLowerCase();
  return value === "light" || value === "dark" ? value : null;
}

export function parseTextSize(output: string): SimulatorTextSize | null {
  const value = output.trim().toLowerCase();
  return (SIMULATOR_TEXT_SIZES as readonly string[]).includes(value) ? (value as SimulatorTextSize) : null;
}

/** Applications from `simctl listapps`; system apps are kept, sorted by name. */
export function parseListApps(output: string): SimulatorToolsApp[] {
  const apps = new Map<string, string>();
  const blocks = output.split(/\n\s*"[^"\n]+"\s*=\s*\{/u);
  for (const block of blocks) {
    const id = /CFBundleIdentifier\s*=\s*"?([A-Za-z0-9.\-_]+)"?;/u.exec(block)?.[1];
    if (!id) continue;
    const name = /CFBundleDisplayName\s*=\s*"?([^";\n]+)"?;/u.exec(block)?.[1]?.trim() ?? id;
    apps.set(id, name);
  }
  return [...apps].map(([bundleId, name]) => ({ bundleId, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Rows of `select service, auth_value from access` into permission states (2 allowed, 0 denied, absent ask). */
export function permissionsFromRows(rows: ReadonlyArray<{ service: string; auth_value: number }>): Partial<Record<SimulatorPermissionService, SimulatorPermissionState>> {
  const out: Partial<Record<SimulatorPermissionService, SimulatorPermissionState>> = {};
  for (const [service, record] of Object.entries(SIMULATOR_PERMISSION_SERVICES) as Array<[SimulatorPermissionService, string]>) {
    const row = rows.find((candidate) => candidate.service === record);
    out[service] = row ? (row.auth_value === 2 || row.auth_value === 3 ? "allowed" : "denied") : "ask";
  }
  return out;
}
