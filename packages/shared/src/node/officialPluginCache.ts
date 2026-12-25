import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE_ID } from "../plugin-marketplaces.js";

interface OfficialPluginCacheRoot {
  /** Cache directory name, that is, the official plugin name. */
  name: string;
  /** The available version directory after the digital perception decrease, the first is the latest version. */
  versionRoots: string[];
}

/**
 * scanning `<plugins storage>/cache/orvlet-plugins-official/<name>/<version>/`.
 * Official Plugins by CLI seed Here, no here installed_plugins.json The record, services Read-only will miss them when you install the records.
 * Version of the catalogue CLI The backup / seed The Lock / temporary directory, and ordered down by digital perception, with CLI Return to consensus.
 */
export async function scanOfficialPluginCacheRoots(
  pluginStorageRoot: string,
): Promise<OfficialPluginCacheRoot[]> {
  const cacheRoot = join(pluginStorageRoot, "cache", ORVLET_OFFICIAL_PLUGIN_MARKETPLACE_ID);
  let pluginEntries;
  try {
    pluginEntries = await readdir(cacheRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const roots: OfficialPluginCacheRoot[] = [];
  for (const pluginEntry of pluginEntries) {
    if (!pluginEntry.isDirectory()) continue;
    const pluginDir = join(cacheRoot, pluginEntry.name);
    let versionEntries;
    try {
      versionEntries = await readdir(pluginDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const versionRoots = versionEntries
      .filter((entry) => entry.isDirectory() && !isTransientCacheEntryName(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) =>
        right.localeCompare(left, undefined, { numeric: true, sensitivity: "base" }),
      )
      .map((version) => join(pluginDir, version));
    if (versionRoots.length > 0) {
      roots.push({ name: pluginEntry.name, versionRoots });
    }
  }
  return roots.sort((left, right) => left.name.localeCompare(right.name));
}

function isTransientCacheEntryName(name: string): boolean {
  return name.includes(".backup") || name.includes(".seed-lock") || name.includes(".tmp-");
}
