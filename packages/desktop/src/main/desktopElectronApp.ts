import { app } from "electron";
import { getAppConfigDir } from "@orvlet/services/node";

type ElectronAppPathName = "appData" | "userData";

export function isElectronAppPackaged(): boolean {
  return (app as unknown as { isPackaged?: boolean } | undefined)?.isPackaged === true;
}

export function getElectronAppPath(name: ElectronAppPathName): string {
  const electronApp = app as unknown as
    | { getPath?: (pathName: ElectronAppPathName) => string }
    | undefined;
  if (electronApp?.getPath) {
    return electronApp.getPath(name);
  }

  // Some modules mocked only in main-process tests require the Electron API,
  // importing desktopRuntimeEnv indirectly may not yield app; the real desktop still runs app.getPath;
  // Node-only tests set the config directory beforehand, to avoid import-time constants breaking unrelated tests.
  return getAppConfigDir();
}
