// Wires the herd service to Node sockets and the filesystem (specs/herdr-integration.md).
import { chmod, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { HerdService, type HerdSettings } from "../app/herdService.js";
import type { OrvletPaneSnapshot } from "../app/paneStatusTracker.js";
import { foregroundCommand } from "./foregroundProcess.js";
import { renderVisibleScreen } from "./virtualScreen.js";
import { startHerdSocketServer } from "./herdSocketServer.js";
import { checkHerdrSocket, listHerdrSocketCandidates } from "./herdrDiscovery.js";
import { connectHerdrSocket } from "./herdrSocketClient.js";

export function createHerdService(input: {
  readSettings(): Promise<HerdSettings>;
  /** Private folder for the Herd socket API and its token. */
  socketFolder?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** The Host's terminals (specs/herd.md); absent on hosts without a terminal service. */
  terminals?: {
    listPaneSnapshots(): OrvletPaneSnapshot[];
    onDynamicData(terminalId: string, listener: (data: string) => void): { dispose(): void };
    write(params: { id: string; data: string }): Promise<void>;
    visibleLines(raw: string): string[];
    /** Row 2389: pane hibernation for the Herd CLI. */
    hibernateAgentPane?(terminalId: string): Promise<import("@orvlet/shared").AgentHibernationOutcome>;
    listHibernatedAgents?(): Promise<import("@orvlet/shared").HibernatedAgentPane[]>;
    wakeHibernatedAgent?(id: string): Promise<import("@orvlet/shared").AgentWakeOutcome>;
  };
}): HerdService {
  const env = input.env ?? process.env;
  if (input.socketFolder) {
    // The folder exists before any command starts, so the command sandbox hides it even when the
    // socket is turned on later (specs/herd.md, "Socket API").
    const folder = input.socketFolder;
    void mkdir(folder, { recursive: true, mode: 0o700 })
      .then(() => chmod(folder, 0o700))
      .catch(() => undefined);
  }
  return new HerdService({
    readSettings: input.readSettings,
    ...(input.socketFolder
      ? {
          startSocketApi: (backend, options) =>
            startHerdSocketServer({ folder: input.socketFolder!, backend, herdrReports: options.herdrReports }),
        }
      : {}),
    listCandidates: () => listHerdrSocketCandidates({ env, home: input.home ?? homedir() }),
    ...(input.terminals
      ? {
          panes: {
            listPanes: () => input.terminals!.listPaneSnapshots(),
            onDynamicData: (terminalId, listener) =>
              input.terminals!.onDynamicData(terminalId, listener),
            visibleLines: (raw: string) => input.terminals!.visibleLines(raw),
            renderScreen: renderVisibleScreen,
            foregroundCommand: (pid: number) => foregroundCommand(pid),
            setInterval: (callback: () => void, ms: number) => {
              const timer = setInterval(callback, ms);
              timer.unref?.();
              return { cancel: () => clearInterval(timer) };
            },
            writeTerminal: (terminalId: string, data: string) =>
              input.terminals!.write({ id: terminalId, data }),
            ...(input.terminals!.hibernateAgentPane
              ? { hibernate: (terminalId: string) => input.terminals!.hibernateAgentPane!(terminalId) }
              : {}),
            ...(input.terminals!.listHibernatedAgents
              ? { hibernated: () => input.terminals!.listHibernatedAgents!() }
              : {}),
            ...(input.terminals!.wakeHibernatedAgent
              ? { wake: (id: string) => input.terminals!.wakeHibernatedAgent!(id) }
              : {}),
          },
        }
      : {}),
    ports: {
      checkSocket: (path) => checkHerdrSocket(path),
      connect: (path) => connectHerdrSocket(path),
      setTimeout: (callback, ms) => {
        const timer = setTimeout(callback, ms);
        timer.unref?.();
        return { cancel: () => clearTimeout(timer) };
      },
    },
  });
}
