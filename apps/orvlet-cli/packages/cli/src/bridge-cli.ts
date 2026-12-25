// Shared pieces of the commands that talk to the running app over the local MCP bridge
// (`orvlet project`, `orvlet theme`, `orvlet open`, `orvlet app`; specs/project-theme-cli.md).
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { McpBridgeMethod, McpBridgeParams, McpBridgeResult } from "@orvlet/shared/mcp-bridge";
import { callMcpBridge, McpBridgeClientError, resolveMcpBridgeFilePath } from "./mcp-serve/bridge-client.js";

export interface BridgeCliContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  version: string;
  cwd?: () => string;
  stdin?: NodeJS.ReadableStream;
  /** Replaced in tests. */
  call?: typeof callMcpBridge;
}

export interface ParsedCli {
  positionals: string[];
  json: boolean;
  help: boolean;
  bridgeFile?: string;
  values: Record<string, string>;
  flags: Set<string>;
  error?: string;
}

/** `--json`, `--bridge-file`, `-h`, plus the command's own value options and boolean flags. */
export function parseBridgeCliArgs(argv: readonly string[], valueOptions: readonly string[] = [], booleanFlags: readonly string[] = []): ParsedCli {
  const parsed: ParsedCli = { positionals: [], json: false, help: false, values: {}, flags: new Set() };
  let endOfOptions = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (endOfOptions || !arg.startsWith("-") || arg === "-") {
      parsed.positionals.push(arg);
    } else if (arg === "--") endOfOptions = true;
    else if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--bridge-file" || valueOptions.includes(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value === "") return { ...parsed, error: `${arg} needs a value.` };
      index += 1;
      if (arg === "--bridge-file") parsed.bridgeFile = value;
      else parsed.values[arg.slice(2)] = value;
    } else if (booleanFlags.includes(arg)) parsed.flags.add(arg.slice(2));
    else if (arg.startsWith("--bridge-file=")) parsed.bridgeFile = arg.slice("--bridge-file=".length);
    else {
      const eq = arg.indexOf("=");
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      if (eq > 0 && valueOptions.includes(name)) parsed.values[name.slice(2)] = arg.slice(eq + 1);
      else return { ...parsed, error: `Unknown option: ${arg}` };
    }
  }
  return parsed;
}

export async function bridgeCall<M extends McpBridgeMethod>(
  context: BridgeCliContext,
  parsed: Pick<ParsedCli, "bridgeFile">,
  clientName: string,
  method: M,
  params: McpBridgeParams<M>,
  timeoutMs = 30_000,
): Promise<McpBridgeResult<M>> {
  return await (context.call ?? callMcpBridge)(method, params, {
    bridgeFilePath: parsed.bridgeFile ?? resolveMcpBridgeFilePath(context.env),
    client: { name: clientName, version: context.version },
    timeoutMs,
  });
}

export function bridgeErrorMessage(error: unknown): string {
  return error instanceof McpBridgeClientError || error instanceof Error ? error.message : String(error);
}

/** The canonical absolute folder for a user-typed path (`/var` and `/private/var` are one folder). */
export async function canonicalFolder(path: string, cwd: string): Promise<string> {
  const absolute = resolve(cwd, path);
  return await realpath(absolute).catch(() => absolute);
}

export type ProjectEntry = McpBridgeResult<"workspaces.list">["workspaces"][number];

/**
 * A project named by id (its workspace key) or by a local folder path. A path only ever matches a
 * local project: a remote workspace is addressed by its identity, never by a path that looks like it.
 */
export async function resolveProjectArg(
  context: BridgeCliContext,
  parsed: Pick<ParsedCli, "bridgeFile">,
  clientName: string,
  arg: string,
  cwd: string,
): Promise<ProjectEntry | undefined> {
  const { workspaces } = await bridgeCall(context, parsed, clientName, "workspaces.list", {});
  const byId = workspaces.find((entry) => entry.workspace === arg && !entry.noProject);
  if (byId) return byId;
  const folder = await canonicalFolder(arg, cwd);
  for (const entry of workspaces) {
    if (entry.remote || entry.noProject) continue;
    if ((await canonicalFolder(entry.workspace, cwd)) === folder) return entry;
  }
  return undefined;
}
