// Plugin dependencies, safe disable and prune (specs/plugin-sources.md, "Plugin dependencies").
// A plugin that is installed because another needs it is marked `autoInstalled`; disabling a
// plugin that an enabled plugin needs is refused with the dependent's name; orphaned
// auto-installed dependencies (nothing installed needs them any more) can be pruned.
import { uninstallMarketplacePlugin } from "./marketplace-install.js";
import { loadInstalledPluginsSync } from "./marketplace-records.js";
import type { InstalledPluginRecord } from "./marketplace-types.js";
import { qualifyDependency } from "./marketplace-values.js";

function dependencyIds(record: InstalledPluginRecord): string[] {
  return (record.dependencies ?? []).map((dependency) => qualifyDependency(dependency, record.marketplace));
}

/** Installed plugins that list `pluginId` among their dependencies. */
export function findInstalledPluginDependents(
  records: readonly InstalledPluginRecord[],
  pluginId: string,
): InstalledPluginRecord[] {
  return records.filter((record) => record.id !== pluginId && dependencyIds(record).includes(pluginId));
}

/**
 * The reason `pluginId` cannot be disabled: an enabled plugin needs it. `isEnabled` answers for
 * the installed plugin ids. Returns undefined when nothing enabled needs it.
 */
export function describeDisableRefusal(input: {
  pluginId: string;
  records: readonly InstalledPluginRecord[];
  isEnabled: (pluginId: string) => boolean;
}): string | undefined {
  const dependents = findInstalledPluginDependents(input.records, input.pluginId).filter((record) =>
    input.isEnabled(record.id),
  );
  if (dependents.length === 0) return undefined;
  const names = dependents.map((record) => record.id).join(", ");
  return `${input.pluginId} cannot be disabled: ${dependents.length === 1 ? "the enabled plugin" : "the enabled plugins"} ${names} ${dependents.length === 1 ? "needs" : "need"} it. Disable ${dependents.length === 1 ? "that plugin" : "those plugins"} first.`;
}

/** Auto-installed dependencies that no remaining installed plugin needs, in removal order. */
export function findOrphanedAutoInstalledPlugins(
  records: readonly InstalledPluginRecord[],
): InstalledPluginRecord[] {
  const remaining = new Map(records.map((record) => [record.id, record]));
  const orphans: InstalledPluginRecord[] = [];
  for (let changed = true; changed; ) {
    changed = false;
    for (const record of [...remaining.values()]) {
      if (record.autoInstalled !== true) continue;
      if (findInstalledPluginDependents([...remaining.values()], record.id).length > 0) continue;
      remaining.delete(record.id);
      orphans.push(record);
      changed = true;
    }
  }
  return orphans;
}

export interface PrunePluginDependenciesResult {
  /** Plugin ids that were (or, with `dryRun`, would be) removed. */
  pruned: string[];
}

/** Removes orphaned auto-installed dependencies and their cached files; plugin data is kept. */
export async function pruneOrphanedPluginDependencies(input: {
  storageRoot: string;
  dryRun?: boolean;
}): Promise<PrunePluginDependenciesResult> {
  const orphans = findOrphanedAutoInstalledPlugins(loadInstalledPluginsSync(input.storageRoot).plugins);
  if (!input.dryRun) {
    for (const orphan of orphans) {
      await uninstallMarketplacePlugin({
        pluginId: orphan.id,
        storageRoot: input.storageRoot,
        removeCache: true,
        keepData: true,
      });
    }
  }
  return { pruned: orphans.map((orphan) => orphan.id) };
}
