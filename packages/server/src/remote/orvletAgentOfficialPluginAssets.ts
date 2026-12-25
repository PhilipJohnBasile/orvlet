import { posix } from "node:path";

export const REMOTE_AGENT_OFFICIAL_PLUGIN_DIR_NAME = "packages";

export const REMOTE_AGENT_OFFICIAL_PLUGIN_PACKAGE_NAMES = [
  "browser-use-plugin",
  // Content-only: the /workflow command and the dynamic-workflows skill.
  "orvlet-guide-plugin",
] as const;

export const REMOTE_AGENT_OFFICIAL_PLUGIN_INCLUDED_TOP_LEVEL_PATHS = [
  ".mcp.json",
  ".orvlet-plugin",
  "README.md",
  // Developing remote plugins copy using independent white lists, missed agents It will only be lost at the remote.
  "agents",
  "commands",
  "dist",
  "docs",
  "hooks",
  "output-styles",
  "package.json",
  // Browser bootstrap It will be dynamically imported from the plugin root directory scripts/browser-client.mjs.
  // developmental SSH Installation if missed scripts, will appear MCP server It has been launched but the browser connects the uninitialized semi-final state.
  "scripts",
  "skills",
  "templates",
] as const;

export const REMOTE_AGENT_OFFICIAL_PLUGIN_REQUIRED_RELATIVE_PATHS = [
  ...REMOTE_AGENT_OFFICIAL_PLUGIN_PACKAGE_NAMES.map(
    (packageName) => `${packageName}/.orvlet-plugin/plugin.json`,
  ),
  // Only the test Browser Use manifest It will put the “plugin shell” disadvantage directory
  // The error is re-use. production remote, developmental remote and release source The examination shares this necessary asset contract.
  //
  // Only listed here browser-use **produced by themselves**of assets. node_repl The hosts are @orvlet/node-repl-host after
  // browser-use No more produced dist/mcp/server.js;
  // This list referred to documents that do not exist, which will make remote asset scrutiny missing the ghost path report.
  // Remote workspaces do not currently load Browser Use, so the host runtime is not in this remote contract.
  // Remote Browser Use support should add node-repl-host to PACKAGE_NAMES above and declare
  // dist/mcp/server.js here, rather than substituting the host product under the browser-use name.
  "browser-use-plugin/docs/api.json",
  "browser-use-plugin/docs/documents.json",
  "browser-use-plugin/docs/overview.md",
  // Remote cache recording The original text, documents.json It will still be wrong to declare lookup Available .
  "browser-use-plugin/docs/recording.md",
  "browser-use-plugin/docs/workflow.md",
  "browser-use-plugin/scripts/browser-client.mjs",
  "browser-use-plugin/skills/control-browser/SKILL.md",
  "browser-use-plugin/skills/web-gui-tester/SKILL.md",
  "orvlet-guide-plugin/commands/workflow.md",
  "orvlet-guide-plugin/skills/dynamic-workflows/SKILL.md",
  "orvlet-guide-plugin/skills/skill-creator/SKILL.md",
  "orvlet-guide-plugin/skills/dynamic-workflows/examples.md",
  "orvlet-guide-plugin/skills/dynamic-workflows/patterns.md",
  "orvlet-guide-plugin/commands/teamwork.md",
  "orvlet-guide-plugin/commands/research.md",
  "orvlet-guide-plugin/skills/teamwork/SKILL.md",
  "orvlet-guide-plugin/skills/deep-research/SKILL.md",
  "orvlet-guide-plugin/commands/grill-me.md",
  // Only tested manifest Unable to find the document plugins lack of skills or visual review Agent.
] as const;

export function buildRemoteAgentOfficialPluginDir(remoteProviderDir: string): string {
  return posix.join(remoteProviderDir, REMOTE_AGENT_OFFICIAL_PLUGIN_DIR_NAME);
}

export function buildRemoteAgentOfficialPluginSourceRelativePath(params: {
  runtimeResourceDir: string;
  platformArch?: string;
}): string {
  return params.platformArch
    ? posix.join(
        params.runtimeResourceDir,
        params.platformArch,
        REMOTE_AGENT_OFFICIAL_PLUGIN_DIR_NAME,
      )
    : posix.join(params.runtimeResourceDir, REMOTE_AGENT_OFFICIAL_PLUGIN_DIR_NAME);
}

export function buildRemoteAgentOfficialPluginRequiredPaths(remoteProviderDir: string): string[] {
  const remoteOfficialPluginDir = buildRemoteAgentOfficialPluginDir(remoteProviderDir);
  return REMOTE_AGENT_OFFICIAL_PLUGIN_REQUIRED_RELATIVE_PATHS.map((relativePath) =>
    posix.join(remoteOfficialPluginDir, relativePath),
  );
}
