import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  createConfig,
  parseCliConfigOverrides,
  resolvePath,
} from "@orvlet/adapters/config";
import {
  createInstalledPluginEvaluationSnapshot,
  previewMarketplacePlugin,
  getPluginDataDir,
} from "@orvlet/adapters/plugins";
import type { PluginMetadata } from "@orvlet/contracts";
import { getCliStorageRoot, getPluginStorageRoot } from "./app/paths.js";
import { withPluginStorageLock } from "./lib/plugin-storage-lock.js";
import { resolveOrvletPlugins } from "./plugins-discovery.js";
import { type OrvletPluginEvaluationSnapshot } from "./plugins-types.js";

export async function createOrvletPluginEvaluationSnapshot(input: {
  pluginId: string;
  workingDirectory: string;
  env?: NodeJS.ProcessEnv;
  userConfigPath?: string;
  projectConfigPath?: string;
  skipUserConfig?: boolean;
  skipProjectConfig?: boolean;
}): Promise<OrvletPluginEvaluationSnapshot> {
  const configResult = createConfig(input);
  const original = configResult.config.plugins;
  if (original.dirs.length) {
    throw new Error("Plugin comparison cannot isolate configured inline roots: the existing configuration owner merges directory lists. Use a configuration without inline roots; no settings were changed.");
  }
  const { managed: _managed, ...editable } = original;
  const plugins = editable;
  const pluginStorageRoot = getPluginStorageRoot(getCliStorageRoot(resolvePath(configResult.config.storage.dir)));
  const snapshot = await withPluginStorageLock(pluginStorageRoot, () => createInstalledPluginEvaluationSnapshot({
    pluginId: input.pluginId, storageRoot: pluginStorageRoot,
  }));
  let expectedOptions: PluginMetadata["configuredOptions"];
  const prepare = async (cwd: string, condition: "baseline" | "treatment"): Promise<readonly string[]> => {
    const materialized = await snapshot.materialize(condition);
    const assignments = [
      `storage.dir=${JSON.stringify(materialized.storageRoot)}`,
      `storage.sessionDbPath=${JSON.stringify(join(materialized.storageRoot, "cli", "db", "db.sqlite"))}`,
      `plugins=${JSON.stringify(plugins)}`,
    ];
    const cliOverrides = parseCliConfigOverrides({ assignments });
    const currentConfig = createConfig({ ...input, workingDirectory: cwd, cliOverrides });
    if (!isDeepStrictEqual(currentConfig.config.plugins, { ...plugins, ...(original.managed ? { managed: original.managed } : {}) })) {
      throw new Error("Plugin comparison configuration changed in the prepared worktree.");
    }
    const outcome = resolveOrvletPlugins({
      ...input,
      workingDirectory: cwd,
      configResult: currentConfig,
      pluginStorageRoot: materialized.pluginStorageRoot,
    });
    const aliases = outcome.plugins.filter((plugin) => plugin.name === snapshot.name);
    const target = outcome.plugins.find((plugin) => plugin.id === snapshot.id);
    if (outcome.diagnostics.some((diagnostic) => diagnostic.pluginId === snapshot.id && diagnostic.severity === "error")) {
      throw new Error("The comparison plugin has loader errors and cannot be evaluated.");
    }
    if (condition === "baseline") {
      if (target || aliases.length) throw new Error("The comparison plugin or a same-name alias is still present in the baseline.");
    } else {
      if (!target?.enabled || target.source !== "cache" || target.rootPath !== materialized.targetRoot || aliases.length !== 1) {
        throw new Error("The comparison plugin must be uniquely enabled as its original installed ID under normal policy.");
      }
      const preview = previewMarketplacePlugin({ name: snapshot.name, marketplace: snapshot.marketplace, storageRoot: materialized.pluginStorageRoot });
      const lspFile = await lstat(join(target.rootPath, ".lsp.json")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!preview?.local || preview.errors.length || preview.hooks.length || preview.mcpServers.length || preview.lspServers.length || lspFile || target.hookDetails.length || target.declaredMcpServerNames.length) {
        throw new Error("Plugin comparison does not support selected hooks, MCP, LSP or unreadable executable declarations; no permission was granted.");
      }
      if (outcome.diagnostics.some((diagnostic) => diagnostic.pluginId === snapshot.id && diagnostic.code === "plugin_unsupported_component")) {
        throw new Error("The comparison plugin contains a component unsupported by the ordinary loader.");
      }
      if (expectedOptions !== undefined && !isDeepStrictEqual(target.configuredOptions, expectedOptions)) {
        throw new Error("The comparison plugin's configured options changed between worktrees.");
      }
      expectedOptions = structuredClone(target.configuredOptions ?? {});
      if (target.dataPath !== getPluginDataDir(materialized.pluginStorageRoot, snapshot.id)) {
        throw new Error("The comparison plugin's data namespace does not match its installed ID.");
      }
    }
    return Object.freeze(assignments.flatMap((assignment) => ["--config", assignment]));
  };
  try {
    // Refuse unsupported or ambiguous branches before the first evaluator agent is scheduled.
    await prepare(input.workingDirectory, "treatment");
    await prepare(input.workingDirectory, "baseline");
    return Object.freeze({ id: snapshot.id, sourceHash: snapshot.sourceHash, prepareWorktree: prepare, dispose: () => snapshot.dispose() });
  } catch (error) {
    await snapshot.dispose();
    throw error;
  }
}
