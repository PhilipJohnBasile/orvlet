// Electron glue for ring groups (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md,
// "Ring groups in Settings"): the supervisor, its settings file next to `setting.json`, the group
// files folder in user data, and the Settings IPC. Every command is validated by the supervisor.
// Nothing here starts a rank: only the Start command does.
import { dirname, join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { MLX_RING_SETTINGS_FILE_NAME, type MlxRingState } from "@orvlet/shared/orvlet-engine-mlx-ring";
import { resolveDesktopSettingsFilePath } from "../desktopSettingsPath.js";
import { registerBeforeClearAllData } from "../clearAllDataHooks.js";
import { MlxRingSupervisor } from "./mlxRingSupervisor.row1187.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface MlxRingInstallation {
  shutdown(): Promise<void>;
}

export function installMlxRing(options: {
  logger: Logger;
  listMainWindows: () => BrowserWindow[];
  executablePath: string | null;
  isOffline: () => boolean;
}): MlxRingInstallation {
  const broadcast = (state: MlxRingState) => {
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.MlxRingStateChanged, state);
      }
    }
  };
  const supervisor = new MlxRingSupervisor({
    executablePath: options.executablePath,
    settingsFilePath: join(dirname(resolveDesktopSettingsFilePath()), MLX_RING_SETTINGS_FILE_NAME),
    groupsDirectory: join(app.getPath("userData"), "mlx-ring"),
    logger: options.logger,
    onStateChanged: broadcast,
    isOffline: options.isOffline,
  });
  const ready = supervisor.initialize().then(
    () => supervisor,
    (error: unknown) => {
      options.logger.warn("[mlx-ring] could not start", error instanceof Error ? error.message : String(error));
      return supervisor;
    },
  );
  ipcMain.handle(PlatformChannels.MlxRingGetState, async () => (await ready).getState());
  ipcMain.handle(PlatformChannels.MlxRingCommand, async (_event, command: unknown) => (await ready).runCommand(command));
  // Delete All Data removes the settings file; this Mac's ranks stop first.
  registerBeforeClearAllData(async () => {
    await (await ready).dispose();
  });
  return {
    shutdown: async () => {
      await (await ready).dispose();
    },
  };
}
