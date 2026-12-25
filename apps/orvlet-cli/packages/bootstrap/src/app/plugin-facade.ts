import type { ConfigResult } from "@orvlet/adapters/config";
import type { PluginLoadOutcome } from "@orvlet/contracts";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE } from "@orvlet/contracts";
import {
  listOrvletPlugins,
  setOrvletPluginEnabled,
  uninstallOrvletMarketplacePlugin,
} from "../plugins.js";
import type {
  OrvletApp,
  OrvletAppOptions,
  OrvletPluginSetResult,
  OrvletPluginUninstallResult,
} from "./types.js";

type PluginFacade = Pick<
  OrvletApp,
  "listPlugins" | "setPluginEnabled" | "uninstallPlugin"
>;

interface CreatePluginFacadeOptions {
  configResult: ConfigResult;
  env?: NodeJS.ProcessEnv;
  officialPluginRoots?: string[];
  pluginStorageRoot?: string;
  workingDirectory: string;
}

function createPluginFacade(options: CreatePluginFacadeOptions): PluginFacade {
  let enabledPlugins = { ...options.configResult.config.plugins.enabledPlugins };
  // There is a mirror of suppressedBuiltins in the session: after removing built-in plugins, if the old suppression set is used at startup, the follow-up list
  // It will be re-analysed, and enabledPlugins likewise maintains a local copy, updated on deletion.
  let suppressedBuiltins = [...options.configResult.config.plugins.suppressedBuiltins];
  const commonOptions = () => ({
    configResult: currentConfigResult(options.configResult, enabledPlugins, suppressedBuiltins),
    env: options.env,
    officialPluginRoots: options.officialPluginRoots,
    pluginStorageRoot: options.pluginStorageRoot,
    workingDirectory: options.workingDirectory,
  });

  return {
    listPlugins: async (): Promise<PluginLoadOutcome> => listOrvletPlugins(commonOptions()),
    setPluginEnabled: async (
      plugin: string,
      enabled: boolean,
    ): Promise<OrvletPluginSetResult> => {
      const result = await setOrvletPluginEnabled({
        ...commonOptions(),
        enabled,
        plugin,
      });
      enabledPlugins = {
        ...enabledPlugins,
        [result.plugin.id]: result.enabled,
      };
      return result;
    },
    uninstallPlugin: async (plugin: string): Promise<OrvletPluginUninstallResult> => {
      const removed = await uninstallOrvletMarketplacePlugin({
        ...commonOptions(),
        pluginId: plugin,
      });
      if (removed) {
        // Removal cleans user config at enabledPlugins[id]; sync the local cache so the follow-up list is not still activated based on the old value.
        const next = { ...enabledPlugins };
        delete next[removed.id];
        enabledPlugins = next;
        // The built-in (official) plugin is marked in suppressedBuiltins; synchronize the local suppression set,
        // Otherwise, the same session's follow-up list will start with the old collection and re-analyse it.
        if (removed.marketplace === ORVLET_OFFICIAL_PLUGIN_MARKETPLACE) {
          if (!suppressedBuiltins.includes(removed.id)) {
            suppressedBuiltins = [...suppressedBuiltins, removed.id];
          }
        }
      }
      return { removed };
    },
  };
}

export function createPluginFacadeForApp(input: {
  configResult: ConfigResult;
  options: OrvletAppOptions;
  workingDirectory: string;
}): PluginFacade {
  return createPluginFacade({
    configResult: input.configResult,
    env: input.options.env,
    officialPluginRoots: input.options.officialPluginRoots,
    pluginStorageRoot: input.options.pluginStorageRoot,
    workingDirectory: input.workingDirectory,
  });
}

function currentConfigResult(
  configResult: ConfigResult,
  enabledPlugins: Record<string, boolean>,
  suppressedBuiltins: string[],
): ConfigResult {
  return {
    ...configResult,
    config: {
      ...configResult.config,
      plugins: {
        ...configResult.config.plugins,
        enabledPlugins,
        suppressedBuiltins,
      },
    },
  };
}
