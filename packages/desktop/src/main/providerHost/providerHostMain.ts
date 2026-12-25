// Electron glue for kept provider hosts (specs/persistent-provider-hosts.md): the keeper command (this
// executable as Node running out/main/providerHostKeeper.js), the private folder next to the
// settings file, the setting as Main last read it, and **End all**.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ipcMain as ElectronIpcMain } from "electron";
import { PlatformChannels, type EndAllProviderHostsResult } from "@orvlet/shared";
import {
  startAgentKeeperProcess,
  type AgentKeeperStartInput,
} from "@orvlet/shared/agent-keeper-control";
import { startOrvletEngineProcess } from "../orvletEngineProcess.js";
import { createBackendRecoveryLease, type BackendRecoveryLease } from "../processRecovery/index.js";
import { endAllKeptAgents } from "./agentKeepersEndAll.js";
import { endAllProviderHosts } from "./providerHostClient.js";
import {
  createKeptEngineStarter,
  DEFAULT_KEEP_RUNNING_IDLE_MINUTES,
  KEEP_RUNNING_IDLE_MINUTES,
  type KeepRunningSetting,
} from "./providerHostEngine.js";

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

export interface KeepRunningSettings {
  orvletEngineKeepRunning?: unknown;
  orvletEngineKeepRunningIdleMinutes?: unknown;
  externalAgentsKeepRunning?: unknown;
}

export interface KeptHostLifecycleState extends KeepRunningSetting {
  externalAgentsKeepRunning: boolean;
}

export function settingFrom(
  settings: KeepRunningSettings | null | undefined,
  previous: KeptHostLifecycleState,
): KeptHostLifecycleState {
  if (!settings) return previous;
  const idle = settings.orvletEngineKeepRunningIdleMinutes;
  return {
    enabled:
      settings.orvletEngineKeepRunning === undefined
        ? previous.enabled
        : settings.orvletEngineKeepRunning === true,
    idleMinutes:
      idle === undefined
        ? previous.idleMinutes
        : (KEEP_RUNNING_IDLE_MINUTES as readonly unknown[]).includes(idle)
          ? (idle as number)
          : DEFAULT_KEEP_RUNNING_IDLE_MINUTES,
    externalAgentsKeepRunning:
      settings.externalAgentsKeepRunning === undefined
        ? previous.externalAgentsKeepRunning
        : settings.externalAgentsKeepRunning === true,
  };
}

export function installKeptEngineSupport(options: {
  settingsFile: string;
  readSettings: () => Promise<KeepRunningSettings>;
  logger: Logger;
  /** Stops the engine this Main uses (End all includes it). */
  stopCurrentEngine: () => Promise<unknown>;
  /** Optional IPC registrar override for headless unit tests. */
  ipc?: {
    handle: (channel: string, listener: () => Promise<EndAllProviderHostsResult>) => void;
  };
  /** Optional startAgentKeeperProcess seam for deterministic unit testing. */
  startAgentKeeper?: typeof startAgentKeeperProcess;
  /** Optional direct engine start and recovery lease seams for deterministic unit testing. */
  startEngine?: typeof startOrvletEngineProcess;
  recoveryLease?: BackendRecoveryLease;
}) {
  const folder = join(dirname(options.settingsFile), "run", "provider-hosts");
  const home = dirname(dirname(dirname(options.settingsFile)));
  const recoveryLease: BackendRecoveryLease = options.recoveryLease ?? createBackendRecoveryLease({
    appDataDirectory: dirname(options.settingsFile),
    stateDir: home,
    onRecovery: (pid) => {
      options.logger.info(`[provider-host] recovered orphaned backend process pid=${pid}`);
    },
    onError: (operation, error) => {
      options.logger.warn(
        `[provider-host] recovery lease ${operation} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    },
  });
  void recoveryLease.recover().catch(() => undefined);
  const startKeeper = options.startAgentKeeper ?? startAgentKeeperProcess;
  let setting: KeptHostLifecycleState = {
    enabled: false,
    idleMinutes: DEFAULT_KEEP_RUNNING_IDLE_MINUTES,
    externalAgentsKeepRunning: false,
  };
  const refresh = async () => {
    setting = settingFrom(await options.readSettings().catch(() => null), setting);
    return setting;
  };
  void refresh();
  const startKeptOrDirect = createKeptEngineStarter({
    folder,
    setting: refresh,
    keeperCommand: () => ({
      file: process.execPath,
      args: [join(import.meta.dirname, "providerHostKeeper.js")],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    }),
    directStart: options.startEngine ?? startOrvletEngineProcess,
  });
  // Row 3295: an engine this Main starts directly (not through a keeper) is a child of Main, so its kernel identity is leased
  // for the next launch to reap if Main dies first. A kept engine belongs to its keeper and is never leased here.
  const startProcess: typeof startOrvletEngineProcess = async (params) => {
    const engine = await startKeptOrDirect(params);
    const direct = !setting.enabled || params.env?.MTL_CAPTURE_ENABLED === "1";
    if (direct) {
      const record = await recoveryLease.track(engine.pid, { expectedExecutable: params.executablePath }).catch(() => undefined);
      if (record) engine.onExit(() => void recoveryLease.release(record).catch(() => undefined));
    }
    return engine;
  };
  const endAll = async (): Promise<EndAllProviderHostsResult> => {
    await options.stopCurrentEngine().catch(() => undefined);
    const engines = await endAllProviderHosts({ folder, logger: options.logger });
    // Kept external agents end too (specs/external-agents.md, "Keep external agents running after quit").
    const agents = await endAllKeptAgents(home, options.logger);
    const result: EndAllProviderHostsResult = {
      ended: engines + agents.ended,
      agentsStillRunning: agents.stillRunning,
    };
    return result;
  };
  const resolveDefaultIpc = (): Pick<typeof ElectronIpcMain, "handle"> | undefined => {
    if (!process.versions.electron) return undefined;
    try {
      const req = createRequire(import.meta.url);
      return (req("electron") as { ipcMain?: Pick<typeof ElectronIpcMain, "handle"> }).ipcMain;
    } catch {
      return undefined;
    }
  };
  const ipcTarget = options.ipc ?? resolveDefaultIpc();
  ipcTarget?.handle(PlatformChannels.EndAllProviderHosts, endAll);
  return {
    startProcess,
    endAll,
    recoveryLease,
    keepRunningOnQuit: () => setting.enabled,
    keepExternalAgentsRunningOnQuit: () => setting.externalAgentsKeepRunning,
    getSettingsSnapshot: () => ({ ...setting }),
    async startExternalAgentKeeper(
      input: Omit<AgentKeeperStartInput, "idleMinutes"> & { idleMinutes?: number },
    ) {
      const current = await refresh();
      if (!current.externalAgentsKeepRunning) {
        throw new Error("Keeping external agents running after quit is disabled.");
      }
      return startKeeper({
        ...input,
        idleMinutes: input.idleMinutes ?? current.idleMinutes,
      });
    },
    async stopKeptExternalAgentsIfDisabled(): Promise<{ ended: number; stillRunning: number }> {
      const current = await refresh();
      if (current.externalAgentsKeepRunning) {
        return { ended: 0, stillRunning: 0 };
      }
      return endAllKeptAgents(home, options.logger);
    },
    applySettingsPatch(patch: KeepRunningSettings) {
      setting = settingFrom(patch, setting);
    },
  };
}
