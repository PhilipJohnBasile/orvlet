import { join } from "node:path";
import { app } from "electron";

export function desktopMacHelperPath(directory: string, binary: string): string | null {
  if (process.platform !== "darwin") return null;
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "resources");
  return join(resources, directory, binary);
}

export function deviceOwnerAuthHelperPath(): string | null {
  return desktopMacHelperPath("device-owner-auth", "orvlet-device-owner-auth");
}
