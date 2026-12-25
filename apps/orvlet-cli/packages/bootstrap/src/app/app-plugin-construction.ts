import type { OfficialPluginDiscoveryRoots } from "./bundled-plugins.js";
import { resolvePluginRuntimeFeatures } from "./plugin-runtime-features.js";
import { resolveBuiltInNodeReplMcpServers } from "./built-in-node-repl.js";
import { loadPluginAgentProfiles, loadOrvletAgentProfiles } from "../subagents.js";
import { resolveStartupPlugins } from "./startup-marks.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";
import { isAppSafeMode, safeModePluginOutcome } from "./safe-mode.js";

export function createAppPluginFacts(ports: AppConstructionAccessors) {
  const cliStorageRoot = ports.cliStorageRoot();
  const configResult = ports.configResult();
  const options = ports.options();
  const logger = ports.logger();
  const startupTimer = ports.startupTimer();
  const workingDirectory = ports.workingDirectory();
  const orvletSubagentProfiles = ports.orvletSubagentProfiles();
  const orvletSubagentProfileOutcome = ports.orvletSubagentProfileOutcome();
  // Safe mode (specs/safe-mode.md): no plugin is discovered, so none contributes anything.
  let officialRoots: OfficialPluginDiscoveryRoots | undefined;
  const pluginOutcome = isAppSafeMode(options) ? safeModePluginOutcome() : resolveStartupPlugins({
    cliStorageRoot,
    onOfficialRoots: (roots) => { officialRoots = roots; },
    configResult,
    env: options.env,
    logger,
    options,
    startupTimer,
    workingDirectory,
  });
  const pluginSubagentProfiles = loadPluginAgentProfiles({
    logger,
    plugins: pluginOutcome.plugins,
    reservedProfileNames: orvletSubagentProfiles.map((profile) => profile.name),
    modelSelectionOverrides: orvletSubagentProfileOutcome.pluginAgentModelSelectionOverrides,
  }).profiles;
  const pluginRuntimeFeatures = resolvePluginRuntimeFeatures(pluginOutcome);
  return { pluginOutcome, pluginSubagentProfiles, pluginRuntimeFeatures, officialRoots };
}

export function createAppBuiltInMcpServers(ports: AppConstructionAccessors) {
  const pluginOutcome = ports.pluginOutcome();
  const workingDirectory = ports.workingDirectory();
  const options = ports.options();
  const builtInMcpServers = {
    ...resolveBuiltInNodeReplMcpServers({
      pluginOutcome,
      workingDirectory,
    }),
    ...options.hostBuiltInMcpServers,
  };
  return builtInMcpServers;
}

export function loadAppAgentProfiles(ports: AppConstructionAccessors): ReturnType<typeof loadOrvletAgentProfiles> {
  const logger = ports.logger();
  const storageRoot = ports.storageRoot();
  const workingDirectory = ports.workingDirectory();
  return loadOrvletAgentProfiles({
      logger,
      storageRoot,
      workingDirectory,
    });
}
