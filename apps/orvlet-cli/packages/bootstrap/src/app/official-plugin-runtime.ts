import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ORVLET_OFFICIAL_PLUGIN_MARKETPLACE,
  ORVLET_PLUGIN_HOST_COMMAND,
  type McpServerConfig,
} from "@orvlet/contracts";
import { ORVLET_PLUGIN_ID_ENV_KEY } from "@orvlet/shared";
import {
  createOfficialPluginCacheRetryBudget,
  type OfficialPluginCacheRetryBudget,
  writeTextFileAtomicallyWithRetry,
} from "./official-plugin-cache-fs.js";

type SeaModule = typeof import("node:sea");

const MCP_SERVER_RELATIVE_PATH = ["dist", "mcp", "server.js"] as const;

export function createBundledMcpRuntimeConfig(input: {
  cwd: string;
  env?: Record<string, string>;
  relativeServerPath?: readonly string[];
  rootPath: string;
  timeoutMs?: number;
}): McpServerConfig | undefined {
  const hostPrefixArgs = officialPluginHostPrefixArgs();
  if (!hostPrefixArgs) return undefined;
  return {
    args: [
      ...hostPrefixArgs,
      join(input.rootPath, ...(input.relativeServerPath ?? MCP_SERVER_RELATIVE_PATH)),
    ],
    command: process.execPath,
    cwd: input.cwd,
    env: {
      ...input.env,
      // Table packaging: process.execPath is the Orvlet Helper; without Node, the model fails in Electron main.
      ELECTRON_RUN_AS_NODE: "1",
    },
    timeoutMs: input.timeoutMs,
    type: "stdio",
  };
}

interface OfficialRuntimeManifestInput {
  pluginName: string;
  retryBudget?: OfficialPluginCacheRetryBudget;
  rootPath: string;
}

export function writeOfficialPluginRuntimeManifest(input: OfficialRuntimeManifestInput): void {
  const manifestPath = join(input.rootPath, ".orvlet-plugin", "plugin.json");
  const currentContents = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(currentContents) as Record<string, unknown>;
  // skill-only / command-only official plugins do not carry mcpServers, so skip the rewrite directly.
  // Previously, calling asRecord(manifest.mcpServers) on undefined would fail,
  // The seed blocks the whole process; listOrvletSkills cannot pull out plugin skills.
  if (manifest.mcpServers === undefined) return;
  const mcpServers = asRecord(manifest.mcpServers);
  const hostPrefixArgs = officialPluginHostPrefixArgs();
  if (!hostPrefixArgs) return;

  // General MCP rewrite for official plugins that declare their own MCP servers.
  for (const [serverKey, serverRaw] of Object.entries(mcpServers)) {
    const mcpServer = asRecord(serverRaw);
    const mcpServerEnv = isRecord(mcpServer.env) ? mcpServer.env : {};
    mcpServer.command = process.execPath;
    mcpServer.args = [...hostPrefixArgs, join(input.rootPath, ...MCP_SERVER_RELATIVE_PATH)];
    mcpServer.env = {
      ...mcpServerEnv,
      // The table is populated when process.execPath is Orvlet Helper.
      // The Official Plugins MCP server lacks the Node Models env; if the timing is wrong in the Electron main process, it triggers deep-link registration and desktop side effects.
      ELECTRON_RUN_AS_NODE: "1",
      // Permission to write the plugin identity (`pluginName@marketplace`, from the local plugin registry; manifest/user env not covered).
      [ORVLET_PLUGIN_ID_ENV_KEY]: `${input.pluginName}@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}`,
    };
    mcpServers[serverKey] = mcpServer;
  }
  manifest.mcpServers = mcpServers;

  const nextContents = `${JSON.stringify(manifest, null, 2)}\n`;
  // Unconditional start rename The same content plugin.json will increase Windows The drug/The Indicators
  // The short-term files occupy. the bits do not touch the file when it is completely consistent; the actual update still keeps the atom’s failure literature when it is true.
  if (nextContents === currentContents) return;
  writeTextFileAtomicallyWithRetry(
    manifestPath,
    nextContents,
    input.retryBudget ?? createOfficialPluginCacheRetryBudget(),
  );
}

export function officialPluginHostPrefixArgs(): string[] | undefined {
  if (isSeaRuntime()) return [ORVLET_PLUGIN_HOST_COMMAND];

  const entrypoint = process.argv[1];
  if (!entrypoint || !isPluginHostEntrypoint(entrypoint, process.execArgv, process.env)) return undefined;

  return [...process.execArgv, resolve(entrypoint), ORVLET_PLUGIN_HOST_COMMAND];
}

/**
 * The plugin host re-executes the current script with `plugin-host`, which is only correct when that
 * script is the Orvlet CLI. Under a test runner (or any script embedding the runtime) the current
 * script is the test file: re-executing it reruns the tests, which start the runtime again and spawn
 * more hosts without bound. Such processes get no official plugin MCP servers instead.
 */
export function isPluginHostEntrypoint(
  entrypoint: string,
  execArgv: readonly string[],
  env: NodeJS.ProcessEnv,
): boolean {
  if (env.NODE_TEST_CONTEXT !== undefined) return false;
  if (execArgv.some((arg) => arg === "--test" || arg.startsWith("--test-"))) return false;
  return !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entrypoint);
}

function isSeaRuntime(): boolean {
  const getBuiltinModule = process.getBuiltinModule as ((id: "node:sea") => SeaModule) | undefined;
  try {
    return getBuiltinModule?.("node:sea").isSea() === true;
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (isRecord(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error("Official plugin manifest has invalid mcpServers.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
