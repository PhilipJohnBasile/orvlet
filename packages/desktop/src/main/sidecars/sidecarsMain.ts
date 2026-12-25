// Electron glue for sidecars (specs/sidecars.md): the supervisor, its file next to `setting.json`,
// the `orvlet` script in the user data folder, and the Settings IPC. Every channel is behind the IPC
// sender gate and every command is validated by the supervisor.
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { SIDECARS_FILE_NAME, type SidecarsState } from "@orvlet/shared/sidecars";
import { resolveDesktopSettingsFilePath } from "../desktopSettingsPath.js";
import { resolveMcpBridgePaths } from "../mcpBridge/mcpBridgeFiles.js";
import { registerBeforeClearAllData } from "../clearAllDataHooks.js";
import { buildSidecarBaseEnv, writeSidecarOrvletScript } from "./sidecarEnvironment.js";
import { SidecarStore } from "./sidecarStore.js";
import { SidecarSupervisor } from "./sidecarSupervisor.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface SidecarsInstallation {
  shutdown(): Promise<void>;
}

export function installSidecars(options: { logger: Logger; listMainWindows: () => BrowserWindow[] }): SidecarsInstallation {
  const { logger } = options;
  const userData = app.getPath("userData");
  const binDir = join(userData, "sidecars", "bin");
  const bridgeFilePath = resolveMcpBridgePaths(userData, tmpdir()).bridgeFile;
  const broadcast = (state: SidecarsState) => {
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.SidecarsStateChanged, state);
      }
    }
  };
  let supervisor: SidecarSupervisor | null = null;
  const ready = (async () => {
    const { computeNextRunAt, isValidCronExpr } = await import("@orvlet/services/node");
    try {
      const { resolveDefaultOrvletAgentCommand } = await import("@orvlet/services/storage-startup");
      const home = app.getPath("home");
      const resolved = resolveDefaultOrvletAgentCommand({
        workspacePath: home,
        workspaceKey: home,
        // Main carries no ORVLET_RUNTIME_ENV; a packaged app never runs a checkout found from its cwd.
        workingDirectoryDiscovery: !app.isPackaged,
      });
      if (resolved) await writeSidecarOrvletScript(binDir, resolved);
      else logger.warn("[sidecars] the orvlet command could not be found; sidecars run without it");
    } catch (error) {
      logger.warn("[sidecars] writing the orvlet script failed", error instanceof Error ? error.message : String(error));
    }
    supervisor = new SidecarSupervisor({
      store: new SidecarStore(join(dirname(resolveDesktopSettingsFilePath()), SIDECARS_FILE_NAME)),
      baseEnv: () => buildSidecarBaseEnv({ parentEnv: process.env, binDir, bridgeFilePath }),
      defaultCwd: app.getPath("home"),
      cron: {
        isValid: (expr) => isValidCronExpr(expr),
        next: (expr, from) => {
          try {
            return computeNextRunAt(expr, from);
          } catch {
            return null;
          }
        },
      },
      logger,
      onStateChanged: broadcast,
    });
    await supervisor.initialize();
    return supervisor;
  })().catch((error: unknown) => {
    logger.warn("[sidecars] could not start", error instanceof Error ? error.message : String(error));
    return null;
  });

  ipcMain.handle(PlatformChannels.SidecarsGetState, async () => (await ready)?.getState() ?? { sidecars: [], error: "Sidecars could not start." });
  ipcMain.handle(PlatformChannels.SidecarsCommand, async (_event, command: unknown) => {
    const current = await ready;
    if (!current) return { ok: false, message: "Sidecars could not start.", state: { sidecars: [] } };
    return current.runCommand(command);
  });
  // Delete All Data removes the file; the programs it describes stop first.
  registerBeforeClearAllData(async () => {
    await (await ready)?.dispose();
  });

  return {
    shutdown: async () => {
      await ready;
      await supervisor?.dispose();
    },
  };
}
