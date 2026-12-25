import { homedir } from "node:os";
import { join } from "node:path";

/** Resolve the shared desktop settings file beneath an explicit app home when one is configured. */
export function resolveDesktopSettingsFilePath(homePath?: string): string {
  const configuredHome = homePath?.trim() || process.env.ORVLET_DESKTOP_HOME_DIR?.trim();
  return join(configuredHome || homedir(), ".orvlet", "v2", "setting.json");
}
