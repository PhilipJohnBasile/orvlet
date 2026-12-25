// How Main starts the Orvlet Engine when kept engines are possible (specs/persistent-provider-hosts.md):
// reattach to an engine a previous Main left running; otherwise, with the setting on, start it
// through a provider host keeper; otherwise start it directly exactly as before. Electron-free.
import type { startOrvletEngineProcess } from "../orvletEngineProcess.js";
import { reattachProviderHost, startProviderHost, type KeeperCommand } from "./providerHostClient.js";

export interface KeepRunningSetting {
  enabled: boolean;
  idleMinutes: number;
}

export const KEEP_RUNNING_IDLE_MINUTES = [10, 30, 120, 480] as const;
export const DEFAULT_KEEP_RUNNING_IDLE_MINUTES = 30;

export function createKeptEngineStarter(options: {
  folder: string;
  setting: () => KeepRunningSetting | Promise<KeepRunningSetting>;
  keeperCommand: () => KeeperCommand;
  directStart: typeof startOrvletEngineProcess;
}): typeof startOrvletEngineProcess {
  let triedReattach = false;
  return async (params) => {
    // Only the first start of this Main looks for an engine a previous Main kept.
    if (!triedReattach) {
      triedReattach = true;
      const reattached = await reattachProviderHost({ folder: options.folder, logger: params.logger }).catch(() => null);
      if (reattached) return reattached;
    }
    const setting = await options.setting();
    // With Metal GPU capture on, the engine is started directly: a kept engine never captures.
    if (!setting.enabled || params.env?.MTL_CAPTURE_ENABLED === "1") return options.directStart(params);
    if (params.signal?.aborted) throw new Error("The Orvlet Engine start was cancelled.");
    return startProviderHost({
      command: options.keeperCommand(),
      folder: options.folder,
      executablePath: params.executablePath,
      engineToken: params.token,
      engineOptions: params.engineOptions,
      idleMinutes: setting.idleMinutes,
      logger: params.logger,
    });
  };
}
