// The MCP configuration files `orvlet mcp add|remove|list|get|login` use (specs/headless-cli.md,
// "MCP configuration"). They are the files Settings → MCP and the agent runtime read
// (packages/desktop/src/main/mcpUserDirectory/): `.orvlet` first, `.agents/mcp.json` only when the
// `.orvlet` file of that scope has no servers. A file that is not valid JSON is never overwritten.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  FOLDER_TRUST_PATH_SEGMENTS,
  folderTrustKey,
  parseFolderTrustText,
  readFolderTrustState,
} from "@orvlet/shared/folder-trust";

export type McpConfigScope = "user" | "project";
export type McpServerEntry = Record<string, unknown>;

export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpConfigError";
  }
}

export interface McpConfigLocation {
  scope: McpConfigScope;
  /** The `.orvlet` file the CLI writes. */
  orvletFile: string;
  /** The `.agents/mcp.json` file the app reads when the `.orvlet` file has no servers. */
  agentsFile: string;
}

export interface McpServerRecord {
  name: string;
  scope: McpConfigScope;
  file: string;
  entry: McpServerEntry;
  /** True when it comes from `.agents/mcp.json` (read only by the CLI). */
  fromAgentsFile: boolean;
}

export function resolveHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || homedir();
}

export function mcpConfigLocation(scope: McpConfigScope, home: string, cwd: string): McpConfigLocation {
  return scope === "user"
    ? { scope, orvletFile: join(home, ".orvlet", "cli", "config.json"), agentsFile: join(home, ".agents", "mcp.json") }
    : { scope, orvletFile: join(cwd, ".orvlet", "config.json"), agentsFile: join(cwd, ".agents", "mcp.json") };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `undefined` when the file does not exist; throws when it exists but cannot be used. */
async function readJsonFile(path: string): Promise<Record<string, unknown> | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new McpConfigError(`Cannot read ${path}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new McpConfigError(`${path} is not valid JSON. Fix it or move it away first; it was not changed.`);
  }
  if (!isRecord(parsed)) throw new McpConfigError(`${path} does not contain a JSON object; it was not changed.`);
  return parsed;
}

function orvletServers(config: Record<string, unknown> | undefined, path: string): Record<string, McpServerEntry> {
  if (!config || config.mcp === undefined) return {};
  if (!isRecord(config.mcp)) throw new McpConfigError(`"mcp" in ${path} is not an object; it was not changed.`);
  const servers = config.mcp.servers;
  if (servers === undefined) return {};
  if (!isRecord(servers)) throw new McpConfigError(`"mcp.servers" in ${path} is not an object; it was not changed.`);
  return Object.fromEntries(Object.entries(servers).filter(([, entry]) => isRecord(entry))) as Record<
    string,
    McpServerEntry
  >;
}

function agentsServers(config: Record<string, unknown> | undefined): Record<string, McpServerEntry> {
  const servers = config?.mcpServers;
  if (!isRecord(servers)) return {};
  return Object.fromEntries(Object.entries(servers).filter(([, entry]) => isRecord(entry))) as Record<
    string,
    McpServerEntry
  >;
}

/** The servers the app uses for one scope, and where they come from. */
export async function readScopeServers(location: McpConfigLocation): Promise<McpServerRecord[]> {
  const own = orvletServers(await readJsonFile(location.orvletFile), location.orvletFile);
  if (Object.keys(own).length > 0) {
    return Object.entries(own).map(([name, entry]) => ({
      name,
      scope: location.scope,
      file: location.orvletFile,
      entry,
      fromAgentsFile: false,
    }));
  }
  let agents: Record<string, McpServerEntry> = {};
  try {
    agents = agentsServers(await readJsonFile(location.agentsFile));
  } catch {
    // The app ignores an unreadable `.agents/mcp.json` too.
  }
  return Object.entries(agents).map(([name, entry]) => ({
    name,
    scope: location.scope,
    file: location.agentsFile,
    entry,
    fromAgentsFile: true,
  }));
}

/**
 * Changes one server in the scope's `.orvlet` file (add when `entry` is given, remove otherwise),
 * keeping every other key. Returns the `.agents/mcp.json` servers that the app stops reading
 * because the `.orvlet` file now has servers.
 */
export async function writeScopeServer(
  location: McpConfigLocation,
  name: string,
  entry: McpServerEntry | undefined,
): Promise<string[]> {
  const current = (await readJsonFile(location.orvletFile)) ?? {};
  const servers = { ...orvletServers(current, location.orvletFile) };
  const hadServers = Object.keys(servers).length > 0;
  if (entry) servers[name] = entry;
  else delete servers[name];
  const mcp = isRecord(current.mcp) ? current.mcp : {};
  const next = { ...current, mcp: { ...mcp, servers } };
  await writeTextAtomic(location.orvletFile, `${JSON.stringify(next, null, 2)}\n`);
  if (hadServers || !entry) return [];
  let hidden: string[] = [];
  try {
    hidden = Object.keys(agentsServers(await readJsonFile(location.agentsFile)));
  } catch {
    hidden = [];
  }
  return hidden;
}

export async function writeTextAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Project scope needs the folder to be trusted in `~/.orvlet/cli/folder-trust.json`
 * (specs/tool-approvals.md, "Folder trust"). An unreadable file trusts nothing.
 */
export async function isProjectFolderTrusted(home: string, cwd: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(join(home, ...FOLDER_TRUST_PATH_SEGMENTS), "utf8");
  } catch {
    return false;
  }
  const parsed = parseFolderTrustText(text);
  if (!parsed.ok) return false;
  const candidates = new Set([cwd, await realpath(cwd).catch(() => cwd)]);
  for (const workspacePath of candidates) {
    if (readFolderTrustState(parsed.file, folderTrustKey({ workspacePath })) === "trusted") return true;
  }
  return false;
}
