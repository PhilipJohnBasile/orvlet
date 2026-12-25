import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AppSettings } from "@orvlet/shared";
import { maybeThrowInjectedFsFault } from "../fs/fsFaultInjection.js";

const backedUpUnreadableSettings = new Map<string, string>();

export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The public status of the settings file from one read (specs/standalone-desktop.md, "Network policy"). */
export function toSettingsFileStatus(
  filePath: string,
  unreadable: { backupPath: string | undefined } | undefined,
): { unreadable: boolean; filePath: string; backupPath?: string } {
  if (!unreadable) return { unreadable: false, filePath };
  return { unreadable: true, filePath, ...(unreadable.backupPath ? { backupPath: unreadable.backupPath } : {}) };
}

export function buildUnreadableSettingsBackupPath(settingsFile: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${settingsFile}.corrupt-${timestamp}`;
}

/**
 * Copies an unreadable settings file aside without touching the original.
 */
export async function backUpUnreadableSettingsFile(
  settingsFile: string,
  raw: string,
  logFn: (...args: unknown[]) => void,
): Promise<string | undefined> {
  const fingerprint = createHash("sha256").update(raw).digest("hex");
  const known = backedUpUnreadableSettings.get(settingsFile);
  if (known?.startsWith(`${fingerprint}:`)) return known.slice(fingerprint.length + 1);
  const dir = dirname(settingsFile);
  const prefix = `${basename(settingsFile)}.corrupt-`;
  try {
    for (const name of await readdir(dir)) {
      if (!name.startsWith(prefix)) continue;
      const candidate = join(dir, name);
      const existing = await readFile(candidate, "utf-8").catch(() => undefined);
      if (existing === raw) {
        backedUpUnreadableSettings.set(settingsFile, `${fingerprint}:${candidate}`);
        return candidate;
      }
    }
  } catch {
    // Listing is only an optimization to avoid duplicate copies.
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const backupPath =
      attempt === 0
        ? buildUnreadableSettingsBackupPath(settingsFile)
        : `${buildUnreadableSettingsBackupPath(settingsFile)}-${attempt}`;
    try {
      maybeThrowInjectedFsFault({ operation: "writeFile", path: backupPath });
      await writeFile(backupPath, raw, { encoding: "utf-8", flag: "wx", mode: 0o600 });
      backedUpUnreadableSettings.set(settingsFile, `${fingerprint}:${backupPath}`);
      logFn("unreadable settings file left in place; copy saved to:", backupPath);
      return backupPath;
    } catch (error) {
      if (errorCode(error) === "EEXIST") continue;
      logFn(
        "unreadable settings file left in place; saving a copy failed:",
        errorCode(error) ?? "error",
      );
      return undefined;
    }
  }
  return undefined;
}

/** Thrown when a settings write would replace a settings file that could not be read. */
export class UnreadableSettingsFileError extends Error {
  readonly code = "SETTINGS_FILE_UNREADABLE";
  constructor(
    readonly settingsFile: string,
    readonly backupPath: string | undefined,
  ) {
    super(
      `Settings were not saved because ${settingsFile} could not be read. The file was left unchanged` +
        (backupPath ? ` and a copy was saved to ${backupPath}` : "") +
        ". Fix or remove the file to save settings again.",
    );
    this.name = "UnreadableSettingsFileError";
  }
}

export function shouldPersistSettingsMigrations(rawValue: unknown): boolean {
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) return false;
  const raw = rawValue as Record<string, unknown>;
  return (
    raw.messageStreamShowReasoningMigrationInitialized !== true ||
    !Object.hasOwn(raw, "askUserQuestionAutoResolutionEnabled")
  );
}

export function keepPriorAskUserQuestionAutoResolution(
  settings: AppSettings,
  rawValue: Record<string, unknown>,
): AppSettings {
  if (Object.hasOwn(rawValue, "askUserQuestionAutoResolutionEnabled")) return settings;
  return { ...settings, askUserQuestionAutoResolutionEnabled: true };
}

/** Merges settings to write with stored entries that must survive the write. */
export function withPreservedEntries(
  settings: AppSettings,
  preserved: Record<string, unknown>,
  patchedKeys: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...settings };
  for (const [key, value] of Object.entries(preserved)) {
    if (!patchedKeys.has(key)) {
      result[key] = value;
    }
  }
  return result;
}
