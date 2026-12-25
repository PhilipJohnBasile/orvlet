import { existsSync, readFileSync } from "node:fs";
import { setDataBaseDir } from "@orvlet/services/node";
import { resolveDesktopSettingsFilePath } from "./desktopSettingsPath.js";
import { resolveDesktopBackgroundAcceptance } from "../../scripts/desktop-runtime-identity.mjs";

export function resolveBootstrapSettingsFile(homePath?: string): string {
  return resolveDesktopSettingsFilePath(homePath);
}

function extractBootstrapDataBaseDir(rawValue: unknown): string | null {
  if (!rawValue || typeof rawValue !== "object") {
    return null;
  }

  const dataBaseDir = (rawValue as { dataBaseDir?: unknown }).dataBaseDir;
  if (typeof dataBaseDir !== "string") {
    return null;
  }

  const trimmed = dataBaseDir.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readBootstrapDataBaseDirFromDisk(
  settingsFile: string = resolveBootstrapSettingsFile(),
): string | null {
  if (!existsSync(settingsFile)) {
    return null;
  }

  try {
    const raw = readFileSync(settingsFile, "utf-8");
    return extractBootstrapDataBaseDir(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function applyEarlyDataBaseDirBootstrap(): string | null {
  if (resolveDesktopBackgroundAcceptance(process.env)) return null;
  const dataBaseDir = readBootstrapDataBaseDirFromDisk();
  if (dataBaseDir) {
    // Inject dataBaseDir early to avoid logger / crashReporter first creating the directory under the default HOME,
    // which would leave logs and crash dumps in two different places once the custom directory is set later.
    setDataBaseDir(dataBaseDir);
  }
  return dataBaseDir;
}
