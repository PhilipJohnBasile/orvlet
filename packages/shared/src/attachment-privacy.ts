/**
 * macOS privacy blocks on attached files (specs/attachment-privacy-blocks.md, ledger row 1683).
 *
 * macOS privacy protection (Files and Folders, Full Disk Access) refuses a read with EPERM
 * ("Operation not permitted"); ordinary POSIX permissions refuse it with EACCES. This module is
 * pure: it classifies an error code, names the protected location for the notice and words the
 * blocked marker the agent receives. It never asks macOS for permission.
 */

import { z } from "zod";

export type AttachmentAccessStatus = "readable" | "privacy-blocked" | "permission-denied" | "missing" | "unreadable";

export interface AttachmentAccessProbe {
  path: string;
  status: AttachmentAccessStatus;
  /** A short, user-facing name of the protected location (only for `privacy-blocked`). */
  location?: string;
}

export interface ProbeAttachmentAccessRequest {
  paths: string[];
}

/** At most this many paths are probed per request; the rest are reported `unreadable`. */
export const MAX_ATTACHMENT_ACCESS_PROBES = 64;

export const PRIVACY_SETTINGS_PANES = ["filesAndFolders", "fullDiskAccess"] as const;
export const privacySettingsPaneSchema = z.enum(PRIVACY_SETTINGS_PANES);
export type PrivacySettingsPane = z.infer<typeof privacySettingsPaneSchema>;

/** Runtime-validated request payload for `PlatformChannels.OpenPrivacyAndSecuritySettings`. */
export const openPrivacyAndSecuritySettingsRequestSchema = privacySettingsPaneSchema.optional();
export type OpenPrivacyAndSecuritySettingsRequest = z.infer<
  typeof openPrivacyAndSecuritySettingsRequestSchema
>;

/** System Settings ▸ Privacy & Security ▸ Files and Folders. Opened only when the user presses the button. */
export const MACOS_PRIVACY_FILES_AND_FOLDERS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders";

/** System Settings ▸ Privacy & Security ▸ Full Disk Access. Opened only when the user presses the button. */
export const MACOS_PRIVACY_FULL_DISK_ACCESS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

/** Maps a validated privacy settings pane request to its fixed macOS System Settings URL; null on unknown panes. */
export function resolveMacPrivacySettingsUrl(rawRequest: unknown): string | null {
  const parsed = openPrivacyAndSecuritySettingsRequestSchema.safeParse(rawRequest);
  if (!parsed.success) return null;
  return parsed.data === "fullDiskAccess"
    ? MACOS_PRIVACY_FULL_DISK_ACCESS_URL
    : MACOS_PRIVACY_FILES_AND_FOLDERS_URL;
}

export function classifyAttachmentAccessError(
  code: unknown,
  platform: NodeJS.Platform | string,
): Exclude<AttachmentAccessStatus, "readable"> {
  if (code === "ENOENT" || code === "ENOTDIR") return "missing";
  if (code === "EPERM") return platform === "darwin" ? "privacy-blocked" : "permission-denied";
  if (code === "EACCES") return "permission-denied";
  return "unreadable";
}

const PROTECTED_HOME_FOLDERS: ReadonlyArray<readonly [string, string]> = [
  ["Desktop", "Desktop"],
  ["Documents", "Documents"],
  ["Downloads", "Downloads"],
  ["Pictures", "Pictures"],
  ["Movies", "Movies"],
  ["Music", "Music"],
  ["Library/Mobile Documents", "iCloud Drive"],
  ["Library/CloudStorage", "a cloud storage folder"],
  ["Library/Mail", "Mail data"],
  ["Library/Messages", "Messages data"],
  ["Library/Safari", "Safari data"],
];

function trimTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/u, "") : value;
}

/** The location named in the notice: a protected home folder, a removable volume or the parent folder. */
export function describePrivacyProtectedLocation(path: string, home: string): string {
  const normalizedHome = trimTrailingSlash(home);
  if (normalizedHome && (path === normalizedHome || path.startsWith(`${normalizedHome}/`))) {
    const relative = path.slice(normalizedHome.length + 1);
    for (const [prefix, label] of PROTECTED_HOME_FOLDERS) {
      if (relative === prefix || relative.startsWith(`${prefix}/`)) return label;
    }
  }
  if (path.startsWith("/Volumes/")) {
    const volume = path.split("/")[2];
    return volume ? `the volume “${volume}”` : "a removable volume";
  }
  const parent = path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || "/";
  return normalizedHome && parent.startsWith(normalizedHome)
    ? `~${parent.slice(normalizedHome.length) || ""}`
    : parent;
}

/** The text the agent receives when it reads a privacy-blocked path (blocked, not missing). */
export function privacyBlockedReadMessage(path: string): string {
  return (
    `Blocked by macOS privacy protection: ${path}. The file exists, but Orvlet is not allowed to read this location. ` +
    "Ask the user to allow access in System Settings > Privacy & Security; do not treat the file as missing."
  );
}

/** The composer notice for a set of blocked probes; null when nothing was blocked. */
export function privacyBlockedNotice(
  probes: readonly AttachmentAccessProbe[],
): { locations: string[]; paths: string[] } | null {
  const blocked = probes.filter((probe) => probe.status === "privacy-blocked");
  if (blocked.length === 0) return null;
  const locations = [...new Set(blocked.map((probe) => probe.location ?? "this location"))];
  return { locations, paths: blocked.map((probe) => probe.path) };
}
