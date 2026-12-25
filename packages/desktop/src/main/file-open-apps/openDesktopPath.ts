import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { shell } from "electron";

/** Call only after the path and any required user confirmation have been checked. */
export async function openDesktopPath(path: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  if (platform !== "linux") return shell.openPath(path);
  if (!isAbsolute(path) || path.includes("\0")) return "Expected an absolute local path.";
  // Electron 41's Linux openPath can launch xdg-open without settling its promise.
  // openExternal reports launcher startup. Build a local URL here, never from a caller's scheme.
  try {
    await stat(path);
    await shell.openExternal(pathToFileURL(path).href);
    return "";
  } catch (error) {
    return error instanceof Error && error.message ? error.message : "Could not open the local path.";
  }
}
