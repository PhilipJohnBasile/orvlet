import {
  resolveManagedPluginDisplay,
  type StorePluginItem,
} from "@/settings/pluginStoreListing.js";
import type {
  SkillSummary,
  OrvletCommand,
  OrvletInstalledPluginSummary,
  OrvletPluginInfo,
  OrvletPluginScope,
} from "@orvlet/shared";
import {
  compareDocumentPluginPriority,
  isInternalOfficialPluginId,
  isPluginCommand,
  isUserCommand,
} from "@orvlet/shared";
import { pluginSearchMatches } from "@/settings/pluginSearch.js";

function canonicalPluginName(value: string): string {
  return value.trim().toLocaleLowerCase();
}

export function selectBuiltInPlugins(
  plugins: readonly OrvletPluginInfo[],
  installedPlugins: readonly OrvletInstalledPluginSummary[],
): OrvletPluginInfo[] {
  const installedIds = new Set(installedPlugins.map((plugin) => plugin.id));
  return plugins.filter(
    (plugin) =>
      plugin.source === "official" &&
      !installedIds.has(plugin.id) &&
      !isInternalOfficialPluginId(plugin.id),
  );
}

interface PluginSettingsGroups {
  installed: OrvletPluginInfo[];
  builtIn: OrvletPluginInfo[];
}

/**
 * The settings page only shows materialized plugins; projects returned as missing by the Agent host config cannot
 * enter Installed / Built-in, otherwise there would be the contradiction of an "installed group" with an uninstalled state.
 */
export function partitionPluginsForSettings(
  plugins: readonly OrvletPluginInfo[],
  builtInPluginIds: ReadonlySet<string>,
): PluginSettingsGroups {
  const materializedPlugins = plugins.filter((plugin) => plugin.packageStatus !== "missing");
  return {
    installed: materializedPlugins.filter((plugin) => !builtInPluginIds.has(plugin.id)),
    builtIn: materializedPlugins
      .filter((plugin) => builtInPluginIds.has(plugin.id))
      .toSorted((left, right) => compareDocumentPluginPriority(left.id, right.id)),
  };
}

export function filterPluginsByQuery(
  plugins: readonly OrvletPluginInfo[],
  query: string,
  itemsById?: ReadonlyMap<string, StorePluginItem>,
  locale = "en-US",
): OrvletPluginInfo[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [...plugins];
  return plugins.filter((plugin) => {
    const candidate = itemsById?.get(plugin.id);
    const item = candidate?.id === plugin.id ? candidate : undefined;
    const display = resolveManagedPluginDisplay(plugin, item, locale);
    return pluginSearchMatches(
      normalizedQuery,
      [plugin.name, plugin.id, plugin.marketplace, display.name, display.description],
      [
        plugin.name,
        item?.listing?.displayName,
        ...Object.values(item?.listing?.displayNameI18n ?? {}),
      ],
    );
  });
}

export function selectPluginsForScope(
  plugins: readonly OrvletPluginInfo[],
  _installedPlugins: readonly OrvletInstalledPluginSummary[],
  _scope: OrvletPluginScope,
): OrvletPluginInfo[] {
  // User / Workspace have already had their own configuration projections returned by plugins/list(configScope).
  // Do not filter by enabledSource/rootSource here anymore; otherwise Workspace will lose its inheritance from User.
  // In the Host inventory, User also appears; the source field after Workspace override pollution is wrongly deleted.
  return [...plugins];
}

/** The Plugins list omits internal runtime hosts; MCP, skill and command projections keep them. */
export function selectListedPluginsForScope(
  plugins: readonly OrvletPluginInfo[],
  installedPlugins: readonly OrvletInstalledPluginSummary[],
  scope: OrvletPluginScope,
): OrvletPluginInfo[] {
  return selectPluginsForScope(plugins, installedPlugins, scope).filter(
    (plugin) => !isInternalOfficialPluginId(plugin.id),
  );
}

export function selectSkillsForScope(
  skills: readonly SkillSummary[],
  scopedPlugins: readonly Pick<OrvletPluginInfo, "id" | "name" | "enabled">[],
  scope: OrvletPluginScope,
): SkillSummary[] {
  const enabledPlugins = scopedPlugins.filter((plugin) => plugin.enabled);
  const scopedPluginIds = new Set(enabledPlugins.map((plugin) => plugin.id));
  const scopedPluginIdsByName = new Map<string, string[]>();
  for (const plugin of enabledPlugins) {
    const name = canonicalPluginName(plugin.name);
    scopedPluginIdsByName.set(name, [...(scopedPluginIdsByName.get(name) ?? []), plugin.id]);
  }
  return skills.filter((skill) => {
    if (skill.scope !== "plugin") {
      return skill.scope === scope;
    }
    if (skill.pluginId) return scopedPluginIds.has(skill.pluginId);
    const matchingIds = skill.pluginName
      ? scopedPluginIdsByName.get(canonicalPluginName(skill.pluginName))
      : undefined;
    // When there is no old pluginId convention, fall back only to the uniquely compatible scenario under the name, avoiding cross-marketplace merging.
    return matchingIds?.length === 1;
  });
}

export function selectCommandsForScope(
  commands: readonly OrvletCommand[],
  scopedPlugins: readonly Pick<OrvletPluginInfo, "id" | "name" | "enabled">[],
  scope: OrvletPluginScope,
): OrvletCommand[] {
  const enabledPlugins = scopedPlugins.filter((plugin) => plugin.enabled);
  const scopedPluginIds = new Set(enabledPlugins.map((plugin) => plugin.id));
  const scopedPluginIdsByName = new Map<string, string[]>();
  for (const plugin of enabledPlugins) {
    const name = canonicalPluginName(plugin.name);
    scopedPluginIdsByName.set(name, [...(scopedPluginIdsByName.get(name) ?? []), plugin.id]);
  }
  return commands.filter((command) => {
    if (isUserCommand(command)) {
      return command.location.scope === (scope === "user" ? "user" : "project");
    }
    if (!isPluginCommand(command)) return false;
    const marketplace = command.pluginMarketplace?.trim() ?? "";
    const pluginId = `${command.pluginName.trim()}@${marketplace}`;
    if (marketplace) return scopedPluginIds.has(pluginId);
    const matchingIds = scopedPluginIdsByName.get(canonicalPluginName(command.pluginName));
    return matchingIds?.length === 1;
  });
}

interface SkillSourceGroup {
  id: string;
  label: string;
  pluginId?: string;
  skills: SkillSummary[];
  source: "direct" | "plugin";
}

export function groupScopedSkillsBySource(
  skills: readonly SkillSummary[],
  directLabel: string,
): SkillSourceGroup[] {
  const direct: SkillSummary[] = [];
  const pluginGroups = new Map<string, SkillSourceGroup>();
  for (const skill of skills) {
    if (skill.scope !== "plugin") {
      direct.push(skill);
      continue;
    }
    const pluginName = skill.pluginName?.trim();
    if (!pluginName) continue;
    const pluginId = skill.pluginId?.trim();
    const id = pluginId || canonicalPluginName(pluginName);
    const group = pluginGroups.get(id) ?? {
      id: `plugin:${id}`,
      label: pluginName,
      ...(pluginId ? { pluginId } : {}),
      skills: [],
      source: "plugin" as const,
    };
    group.skills.push(skill);
    pluginGroups.set(id, group);
  }
  return [
    ...(direct.length > 0
      ? [
          {
            id: "direct",
            label: directLabel,
            skills: direct,
            source: "direct" as const,
          },
        ]
      : []),
    ...Array.from(pluginGroups.values()).sort((left, right) =>
      left.label.localeCompare(right.label),
    ),
  ];
}
