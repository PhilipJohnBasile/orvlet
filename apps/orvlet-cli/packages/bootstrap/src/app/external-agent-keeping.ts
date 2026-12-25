// Whether and how an external agent is kept after quit (specs/external-agents.md, "Keep external
// agents running after quit"): the desktop setting `externalAgentsKeepRunning`, the records folder of
// the desktop home, and this CLI started again as the keeper.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KeptAgentOptions } from "@orvlet/adapters/external-agent";
import {
  AGENT_KEEPER_IDLE_MINUTES,
  AGENT_KEEPER_SUBCOMMAND,
  agentKeeperKey,
} from "@orvlet/shared/agent-keeper-record";

/** The desktop home: `$ORVLET_DESKTOP_HOME_DIR`, else `$HOME`, else the account's home. */
export function desktopHomeFor(env: NodeJS.ProcessEnv): string {
  return env.ORVLET_DESKTOP_HOME_DIR?.trim() || env.HOME?.trim() || homedir();
}

async function keepRunningEnabled(home: string): Promise<boolean> {
  try {
    const settings = JSON.parse(await readFile(join(home, ".orvlet", "v2", "setting.json"), "utf8")) as unknown;
    return (settings as { externalAgentsKeepRunning?: unknown } | null)?.externalAgentsKeepRunning === true;
  } catch {
    return false;
  }
}

async function isSeaRuntime(): Promise<boolean> {
  try {
    const sea = (await import("node:sea")) as { isSea?: () => boolean };
    return sea.isSea?.() === true;
  } catch {
    return false;
  }
}

/** This CLI started again as the keeper: the SEA binary, or Node with the CLI's entry script. */
export async function selfAgentKeeperCommand(): Promise<{ file: string; args: string[] }> {
  if ((await isSeaRuntime()) || !process.argv[1]) return { file: process.execPath, args: [...AGENT_KEEPER_SUBCOMMAND] };
  return { file: process.execPath, args: [process.argv[1], ...AGENT_KEEPER_SUBCOMMAND] };
}

/** The kept-agent options for this start, or undefined when the setting is off. */
export async function resolveKeptAgentOptions(input: {
  env: NodeJS.ProcessEnv;
  workspaceKey: string;
  taskId: string;
  agentId: string;
  /** The catalog entry's own environment variable names (the fingerprint's env part). */
  configuredEnvNames: readonly string[];
  keeperCommand?: { file: string; args: string[] };
}): Promise<KeptAgentOptions | undefined> {
  const home = desktopHomeFor(input.env);
  if (!(await keepRunningEnabled(home))) return undefined;
  return {
    home,
    key: agentKeeperKey({ workspaceKey: input.workspaceKey, taskId: input.taskId, agentId: input.agentId }),
    agentId: input.agentId,
    keeperCommand: input.keeperCommand ?? (await selfAgentKeeperCommand()),
    keeperEnv: input.env,
    idleMinutes: AGENT_KEEPER_IDLE_MINUTES,
    configuredEnvNames: input.configuredEnvNames,
  };
}
