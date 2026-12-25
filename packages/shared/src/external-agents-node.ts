import { validateOpenCodeServerUrl } from "./opencode-server.js";
import { accountConflicts, agentIntegration, agentThreadHome } from "./external-agent-accounts.js";
import { agentAccountIdentity, agentSignOutPlan, checkInstanceHomes } from "./external-agent-accounts-node.js";
/**
 * Node side of external agents (specs/external-agents.md): PATH lookup and the custom-entry file.
 * Detection only checks that an executable file exists; nothing is executed.
 */
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import {
  buildExternalAgentCatalog,
  displayCommandLine,
  EXTERNAL_AGENTS_CONFIG_FILE_NAME,
  parseExternalAgentsConfig,
  parseExternalAgentMcpTools,
  parseExternalAgentClientTerminals,
  parseExternalAgentModeApprovals,
  type ExternalAgentModeApprovals,
  type ExternalAgentCatalogEntry,
  type ExternalAgentMcpTools,
  type ExternalAgentProtocol,
  type ExternalAgentListItem,
  type ExternalAgentListResult,
  type ParsedExternalAgentsConfig,
} from "./external-agents.js";

export interface ExternalAgentLookupEnv {
  PATH?: string;
  HOME?: string;
  [key: string]: string | undefined;
}

/** `~/.orvlet/cli/external-agents.json` on this machine. */
export function resolveExternalAgentsConfigPath(env: ExternalAgentLookupEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ".orvlet", "cli", EXTERNAL_AGENTS_CONFIG_FILE_NAME);
}

export type ExternalAgentsConfigRead =
  | { kind: "missing" }
  | { kind: "ok"; config: ParsedExternalAgentsConfig }
  | { kind: "invalid"; message: string };

export async function readExternalAgentsConfig(path: string, homeDir = homedir()): Promise<ExternalAgentsConfigRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid", message: `Could not read ${path}: ${errorMessage(error)}` };
  }
  try {
    const config = parseExternalAgentsConfig(JSON.parse(text));
    const agents: ParsedExternalAgentsConfig["agents"] = [];
    const skipped = new Set(config.skipped.map(({ index }) => index));
    let index = 0;
    for (const agent of config.agents) {
      while (skipped.has(index)) index++;
      try {
        await checkInstanceHomes(agent, homeDir);
        agents.push(agent);
      } catch {
        const message = agent.sharedHome
          ? "needs separate, verifiable Codex homes with private login files."
          : "needs an absolute configuration folder that can be verified.";
        config.skipped.push({ index, message: agent.id + " " + message });
      }
      index++;
    }
    return { kind: "ok", config: { ...config, agents } };
  } catch (error) {
    return { kind: "invalid", message: `${path} is not a valid external agents file: ${errorMessage(error)}` };
  }
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolves a command name to an executable path on PATH (or checks an absolute path). */
export async function findExecutableOnPath(
  command: string,
  env: ExternalAgentLookupEnv = process.env,
): Promise<string | null> {
  if (!command.trim()) return null;
  if (isAbsolute(command)) return (await isExecutableFile(command)) ? command : null;
  if (command.includes("/") || command.includes("\\")) return null;
  // Only absolute PATH entries: an empty or relative entry (`.`, `bin`, `::`) would resolve against
  // the current directory, which may be an untrusted project, so it is ignored.
  const pathValue =
    typeof env.PATH === "string"
      ? env.PATH
      : process.platform === "win32"
        ? (Object.entries(env).find(([k, v]) => k.toLowerCase() === "path" && typeof v === "string")?.[1] ?? "")
        : "";
  const directories = pathValue
    .split(delimiter)
    .map((entry) => (process.platform === "win32" ? entry.trim().replace(/^"(.*)"$/u, "$1") : entry))
    .filter((entry) => entry.trim().length > 0 && isAbsolute(entry));
  const names =
    process.platform === "win32" && !/\.[a-z0-9]+$/iu.test(command)
      ? [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`, `${command}.com`]
      : [command];
  for (const directory of directories) {
    for (const name of names) {
      const candidate = join(directory, name);
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export interface ResolvedExternalAgent {
  entry: ExternalAgentCatalogEntry;
  command: string;
  args: string[];
  executablePath: string;
  protocol: ExternalAgentProtocol;
}

/** The first installed candidate of an entry, or null when none is on PATH. */
export async function resolveExternalAgentCommand(
  entry: ExternalAgentCatalogEntry,
  env: ExternalAgentLookupEnv = process.env,
): Promise<ResolvedExternalAgent | null> {
  for (const candidate of entry.candidates) {
    const executablePath = await findExecutableOnPath(candidate.command, env);
    if (executablePath) {
      return {
        entry,
        command: candidate.command,
        args: [...candidate.args],
        executablePath,
        protocol: candidate.protocol ?? "acp",
      };
    }
  }
  return null;
}

export interface ExternalAgentCatalogSnapshot {
  catalog: ExternalAgentCatalogEntry[];
  configPath: string;
  configError?: string;
  configSkipped?: Array<{ index: number; message: string }>;
}

/** Built-in entries plus this machine's custom entries. An invalid file contributes nothing. */
export async function loadExternalAgentCatalog(
  env: ExternalAgentLookupEnv = process.env,
): Promise<ExternalAgentCatalogSnapshot> {
  const configPath = resolveExternalAgentsConfigPath(env);
  const read = await readExternalAgentsConfig(configPath, env.HOME ?? "");
  if (read.kind === "invalid") {
    return { catalog: buildExternalAgentCatalog([]), configPath, configError: read.message };
  }
  const agents = read.kind === "ok" ? read.config.agents : [];
  const compactionSettings = read.kind === "ok" ? read.config.compactionSettings : {};
  const disabledBuiltIns = read.kind === "ok" ? read.config.disabledBuiltIns : [];
  const skipped = read.kind === "ok" && read.config.skipped.length > 0 ? read.config.skipped : undefined;
  return {
    catalog: buildExternalAgentCatalog(agents, disabledBuiltIns).map((entry) => ({
      ...entry,
      ...(compactionSettings[entry.id] ? { compactionSettings: compactionSettings[entry.id] } : {}),
    })),
    configPath,
    ...(skipped ? { configSkipped: skipped } : {}),
  };
}

/**
 * The optional per-agent MCP tool selection in the same file (row 3100). An absent entry leaves the
 * Orvlet bridge off for that agent; an unreadable or invalid file contributes nothing.
 */
export async function readExternalAgentMcpTools(
  env: ExternalAgentLookupEnv = process.env,
): Promise<ExternalAgentMcpTools> {
  try {
    const raw: unknown = JSON.parse(await readFile(resolveExternalAgentsConfigPath(env), "utf8"));
    return parseExternalAgentMcpTools(
      typeof raw === "object" && raw !== null ? (raw as { mcpTools?: unknown }).mcpTools : undefined,
    );
  } catch {
    return {};
  }
}

/** The opt-in per-agent switch that makes approvals follow the task's permission mode (row 3098). */
export async function readExternalAgentModeApprovals(
  env: ExternalAgentLookupEnv = process.env,
): Promise<ExternalAgentModeApprovals> {
  try {
    const raw: unknown = JSON.parse(await readFile(resolveExternalAgentsConfigPath(env), "utf8"));
    return parseExternalAgentModeApprovals(
      typeof raw === "object" && raw !== null ? (raw as { modeApprovals?: unknown }).modeApprovals : undefined,
    );
  } catch {
    return {};
  }
}

/** The opt-in per-agent switch that lets an ACP agent run its commands through Orvlet terminals (row 3099). */
export async function readExternalAgentClientTerminals(
  env: ExternalAgentLookupEnv = process.env,
): Promise<ExternalAgentModeApprovals> {
  try {
    const raw: unknown = JSON.parse(await readFile(resolveExternalAgentsConfigPath(env), "utf8"));
    return parseExternalAgentClientTerminals(typeof raw === "object" && raw !== null ? (raw as { clientTerminals?: unknown }).clientTerminals : undefined);
  } catch {
    return {};
  }
}

/** The catalog with availability, for the Agent menu and Settings. */
export async function listExternalAgents(
  env: ExternalAgentLookupEnv = process.env,
): Promise<ExternalAgentListResult> {
  const snapshot = await loadExternalAgentCatalog(env);
  const agents: ExternalAgentListItem[] = await Promise.all(
    snapshot.catalog.map(async (entry) => {
      const compactionSettings = entry.compactionSettings;
      if (entry.endpoint !== undefined) {
        return {
          id: entry.id,
          title: entry.title,
          source: entry.source,
          installed: true,
          commandLine: entry.endpoint,
          installHint: entry.installHint,
          env: [],
          endpoint: entry.endpoint,
          ...(compactionSettings ? { compactionSettings } : {}),
        } satisfies ExternalAgentListItem;
      }
      const resolved = await resolveExternalAgentCommand(entry, env);
      const custom = entry.source === "custom" ? entry.candidates[0] : undefined;
      const signOut = resolved && await agentSignOutPlan(entry, resolved.executablePath, resolved.protocol, env);
      return {
        id: entry.id,
        title: entry.title,
        source: entry.source,
        ...(entry.integration ? { integration: entry.integration } : {}),
        installed: resolved !== null,
        ...(resolved ? { commandLine: displayCommandLine(resolved.executablePath, resolved.args) } : {}),
        installHint: entry.installHint,
        env: [...entry.env],
        ...(custom ? { command: custom.command, args: [...custom.args] } : {}),
        ...(entry.registry ? { registry: entry.registry } : {}),
        ...(entry.loginHint ? { loginHint: entry.loginHint } : {}),
        ...(entry.envValues ? { envValues: { ...entry.envValues } } : {}),
        ...(entry.sensitiveEnv && entry.sensitiveEnv.length > 0 ? { sensitiveEnv: [...entry.sensitiveEnv] } : {}),
        ...(entry.accent ? { accent: entry.accent } : {}),
        ...(compactionSettings ? { compactionSettings } : {}),
        ...(entry.disabled ? { disabled: true, installed: false, blockedReason: "Turned off in Settings." } : {}),
        ...(resolved && entry.updateArgs
          ? { updateCommand: displayCommandLine(resolved.executablePath, entry.updateArgs) }
          : {}),
        ...(signOut ? { signOutCommand: signOut.command } : {}),
        protocol: resolved?.protocol ?? entry.candidates[0]?.protocol ?? "acp",
      };
    }),
  );
  await markInstanceAccounts(snapshot.catalog, agents, env);
  return {
    agents,
    configPath: snapshot.configPath,
    ...(snapshot.configError ? { configError: snapshot.configError } : {}),
    ...(snapshot.configSkipped ? { configSkipped: snapshot.configSkipped } : {}),
  };
}

/** Adds each agent's thread folder, and a conflict note when two instances show one login (rows 3066, 3067). */
async function markInstanceAccounts(
  catalog: readonly ExternalAgentCatalogEntry[],
  agents: ExternalAgentListItem[],
  env: ExternalAgentLookupEnv,
): Promise<void> {
  const home = env.HOME ?? homedir();
  const identities = await Promise.all(
    catalog
      .filter((entry) => entry.accountEnv?.length)
      .map(async (entry) => ({
        id: entry.id,
        integration: agentIntegration(entry),
        identity: await agentAccountIdentity(entry, home),
      })),
  );
  const conflicts = accountConflicts(identities);
  for (const agent of agents) {
    const entry = catalog.find((candidate) => candidate.id === agent.id);
    if (!entry?.accountEnv?.length) continue;
    agent.accountHome = agentThreadHome(entry, home);
    const conflict = conflicts.get(agent.id);
    if (conflict) agent.accountConflict = conflict;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read only the configured existing-server URL; credentials remain private to the Host. */
export async function readOpenCodeServerUrl(env: ExternalAgentLookupEnv = process.env): Promise<string | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(resolveExternalAgentsConfigPath(env), "utf8"));
    if (typeof raw !== "object" || raw === null) return undefined;
    const value = (raw as { opencodeServers?: Record<string, { url?: unknown }> }).opencodeServers?.opencode?.url;
    if (value === undefined) return undefined;
    const check = validateOpenCodeServerUrl(typeof value === "string" ? value : "");
    if (!check.ok || !check.normalized) throw new Error("The configured OpenCode server URL is invalid.");
    return check.normalized;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// Child handles stay in the process that owns them.
export {
  NATIVE_RESUME_IDLE_EVICT_MS,
  NON_RESUME_IDLE_EVICT_MS,
  ProviderSessionEvictionManager,
  type EvictableProviderSession,
  type ProviderSessionEvictionOptions,
} from "./provider-session-eviction.js";
