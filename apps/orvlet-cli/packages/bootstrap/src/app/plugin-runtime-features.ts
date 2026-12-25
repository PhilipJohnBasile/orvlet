import { join } from "node:path";
import type { AgentRuntimeConfig } from "@orvlet/core";
import type { PluginLoadOutcome } from "@orvlet/contracts";
import { OFFICIAL_BROWSER_USE_PLUGIN_ID } from "./official-plugin-definitions.js";

type RuntimeFeaturesConfig = NonNullable<AgentRuntimeConfig["runtimeFeatures"]>;

export function resolvePluginRuntimeFeatures(
  pluginOutcome: Pick<PluginLoadOutcome, "plugins">,
): RuntimeFeaturesConfig {
  const browserUsePlugin = pluginOutcome.plugins.find(
    (plugin) => plugin.id === OFFICIAL_BROWSER_USE_PLUGIN_ID && plugin.enabled,
  );
  if (!browserUsePlugin) {
    return {};
  }
  return {
    // Node REPL runs as the node_repl MCP server; only the BrowserControlPort injection is enabled
    // here, and core no longer registers bare js* tools.
    browserUse: true,
    browserDocumentationRoot: join(browserUsePlugin.rootPath, "docs"),
  };
}
