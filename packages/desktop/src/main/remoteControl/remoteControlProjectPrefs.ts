import { readFile } from "node:fs/promises";
import type { ProjectPrefsEntry } from "@orvlet/shared";
import { resolveDesktopSettingsFilePath } from "../desktopSettingsPath.js";

/** The project preferences saved in the desktop settings file, or undefined when it cannot be read. */
export async function readDesktopProjectPrefs(): Promise<Record<string, ProjectPrefsEntry> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(resolveDesktopSettingsFilePath(), "utf8")) as { projectPrefs?: Record<string, ProjectPrefsEntry> };
    return parsed.projectPrefs;
  } catch {
    return undefined;
  }
}
