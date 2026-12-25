import type { McpServerConfig, PluginLoadOutcome } from "@orvlet/contracts";
import { NODE_REPL_STATIC_TOOLS } from "@orvlet/contracts/tools/node-repl";
import { createBundledMcpRuntimeConfig } from "./official-plugin-runtime.js";
import {
  OFFICIAL_BROWSER_USE_PLUGIN_ID,
  OFFICIAL_NODE_REPL_HOST_PLUGIN_ID,
} from "./official-plugin-definitions.js";

const BUILT_IN_NODE_REPL_SERVER_NAME = "node_repl";

/**
 * `node_repl` is an official capability shared by host tools, not an MCP plugin declared by any plugin manifest. The product is a separate
 * `node-repl-host` seed unit (not listed, not exposed to users); Browser Use contributes only its
 * own skill, docs, and native dependency root.
 */
export function resolveBuiltInNodeReplMcpServers(input: {
  pluginOutcome: Pick<PluginLoadOutcome, "plugins">;
  workingDirectory: string;
}): Record<string, McpServerConfig> {
  const browserUsePackage = input.pluginOutcome.plugins.find(
    (plugin) => plugin.id === OFFICIAL_BROWSER_USE_PLUGIN_ID && plugin.enabled,
  );
  if (!browserUsePackage) return {};
  // The hosts themselves do not take part in the activation decision: it is not a capability, it is not exposed to the user, and its absence simply means no hosts can run.
  // It must be safe when not registered, rather than falling back to the old artifact in the plugin package.
  const hostPackage = input.pluginOutcome.plugins.find(
    (plugin) => plugin.id === OFFICIAL_NODE_REPL_HOST_PLUGIN_ID,
  );
  if (!hostPackage) return {};

  const nodeRepl = createBundledMcpRuntimeConfig({
    cwd: input.workingDirectory,
    env: { ORVLET_PLUGIN_ROOT: browserUsePackage.rootPath },
    rootPath: hostPackage.rootPath,
    timeoutMs: 600_000,
  });
  if (!nodeRepl) return {};
  return {
    [BUILT_IN_NODE_REPL_SERVER_NAME]: {
      ...nodeRepl,
      isolation: "workspace",
      protocolVersion: "2026-07-28",
      // Listed from static definitions; the helper process starts on the first call (specs/resident-memory.md).
      deferredTools: NODE_REPL_STATIC_TOOLS.map((tool) => ({ ...tool })),
    },
  };
}
