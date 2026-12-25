// Reads the user's own setting.json without administrator policy (specs/settings-structure.md,
// "Stored settings recovery"). An unreadable file is copied aside and never replaced.
import { readFile } from "node:fs/promises";
import type { AppSettings } from "@orvlet/shared";
import { appSettingsSchema, collectPreservedAppSettingsEntries, listInvalidAppSettingsFields } from "@orvlet/shared";
import {
  backUpUnreadableSettingsFile,
  delay,
  errorCode,
  keepPriorAskUserQuestionAutoResolution,
  shouldPersistSettingsMigrations,
} from "./settingFilePersistence.js";

const SETTINGS_PARSE_RETRY_DELAY_MS = 300;
const SETTINGS_PARSE_RETRY_COUNT = 3;

function isSettingsObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The user's settings file alone, before administrator policy is layered on. */
export interface UserSettingsFileRead {
  base: AppSettings;
  storedKeys: string[];
  needsMigrationPersist: boolean;
  preserved: Record<string, unknown>;
  unreadable?: { backupPath: string | undefined };
}

const MISSING_SETTINGS_FILE = (): UserSettingsFileRead => ({
  base: appSettingsSchema.parse({}),
  storedKeys: [],
  needsMigrationPersist: false,
  preserved: {},
});

export async function readUserSettingsFile(
  settingsFile: string,
  log: (...args: unknown[]) => void,
  debugLog: (...args: unknown[]) => void,
): Promise<UserSettingsFileRead> {
  let raw: string;
  try {
    debugLog("reading settings from:", settingsFile);
    raw = await readFile(settingsFile, "utf-8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      debugLog("settings file missing, using defaults");
      return MISSING_SETTINGS_FILE();
    }
    log("settings file could not be read, using defaults and refusing writes:", errorCode(err) ?? "error");
    return { ...MISSING_SETTINGS_FILE(), unreadable: { backupPath: undefined } };
  }

  let rawValue: unknown;
  try {
    rawValue = JSON.parse(raw);
  } catch {
    for (let retryAttempt = 1; retryAttempt <= SETTINGS_PARSE_RETRY_COUNT; retryAttempt += 1) {
      await delay(SETTINGS_PARSE_RETRY_DELAY_MS);
      try {
        raw = await readFile(settingsFile, "utf-8");
        rawValue = JSON.parse(raw);
        break;
      } catch (retryError) {
        if (errorCode(retryError) === "ENOENT") return MISSING_SETTINGS_FILE();
      }
    }
  }

  const result = isSettingsObject(rawValue) ? appSettingsSchema.safeParse(rawValue) : undefined;
  if (!result?.success) {
    const backupPath = await backUpUnreadableSettingsFile(settingsFile, raw, log);
    return { ...MISSING_SETTINGS_FILE(), unreadable: { backupPath } };
  }

  const invalidFields = listInvalidAppSettingsFields(rawValue);
  if (invalidFields.length > 0) {
    log("settings fields with invalid stored values use their defaults:", invalidFields.join(", "));
  }
  debugLog("read settings keys:", Object.keys(result.data).join(", "));
  return {
    base: keepPriorAskUserQuestionAutoResolution(result.data, rawValue as Record<string, unknown>),
    storedKeys: Object.keys(rawValue as Record<string, unknown>),
    needsMigrationPersist: shouldPersistSettingsMigrations(rawValue),
    preserved: collectPreservedAppSettingsEntries(rawValue),
  };
}

