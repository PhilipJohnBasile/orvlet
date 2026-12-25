// Protocol handler for the plugin reference dialogue catalog.
// and plugins.ts (Installed/Marketplace/Subfile): this query is a read-only projection for the session/draft picker,
// and plugins.ts is prohibited when near the max-lines threshold.
import {
  orvletPluginsReferenceCatalogParamsSchema,
  type OrvletPluginReferenceCatalogEntry,
  type OrvletPluginsReferenceCatalogResult,
} from "@orvlet/shared";
import type { PluginReferenceCatalogEntry } from "@orvlet/contracts";
import { buildPluginReferenceCatalog } from "@orvlet/core";
import { getOrvletPluginsOverview, resolveOrvletPlugins } from "../plugins.js";
import {
  parseParams,
  requireSession,
  type OrvletProtocolAgentServerContext,
} from "./server-types.js";

// Picker authority: with sessionId → use the session-owned identity catalog created at session cold start;
// without it → the workspace's current catalog (new draft). If the session does not exist, it is a protocol error and fails closed,
// The workspace authority must not be silent; otherwise the two authorities—draft and meeting—will be confused.
export async function getPluginReferenceCatalog(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  includeCategory = false,
): Promise<OrvletPluginsReferenceCatalogResult> {
  const params = parseParams(orvletPluginsReferenceCatalogParamsSchema, rawParams);
  if (params.sessionId) {
    const record = requireSession(context, params.sessionId);
    const displayByPluginId = resolveReferenceListingDisplayByPluginId(
      params.workspace.workspacePath,
    );
    return {
      authority: "session",
      plugins: record.app
        .getPluginReferenceCatalog()
        .plugins.map((entry) => toReferenceCatalogEntry(entry, displayByPluginId, includeCategory)),
    };
  }
  const outcome = resolveOrvletPlugins({
    workingDirectory: params.workspace.workspacePath,
  });
  const displayByPluginId = resolveReferenceListingDisplayByPluginId(
    params.workspace.workspacePath,
  );
  return {
    authority: "workspace",
    plugins: buildPluginReferenceCatalog(outcome.plugins).plugins.map((entry) =>
      toReferenceCatalogEntry(entry, displayByPluginId, includeCategory),
    ),
  };
}

/**
 * icon/displayName(I18n) are variable display projections from the target Host Marketplace listing, not included in freezing
 * Session Source: the Shop listing is the source of truth for the original symbol/local name; plugin
 * manifest/runtime metadata do not carry them. workingDirectory is used only with Host/config
 * data at the boundary location; here is the stable ID join, used only for Picker/chip display and search,
 * reminder: it is consumed only by the core identity catalog.
 */
interface PluginReferenceListingDisplay {
  category?: string;
  icon?: string;
  displayName?: string;
  displayNameI18n?: Record<string, string>;
  description?: string;
  descriptionI18n?: Record<string, string>;
}

function resolveReferenceListingDisplayByPluginId(
  workspacePath: string,
): Map<string, PluginReferenceListingDisplay> {
  const overview = getOrvletPluginsOverview({ workingDirectory: workspacePath });
  const displayByPluginId = new Map<string, PluginReferenceListingDisplay>();
  for (const plugin of [
    ...overview.availablePlugins,
    ...overview.installedPlugins,
    ...overview.restorableBuiltins,
  ]) {
    const category = plugin.listing?.category?.trim();
    const icon = plugin.listing?.icon?.trim();
    const displayName = plugin.listing?.displayName?.trim();
    const displayNameI18n = plugin.listing?.displayNameI18n;
    const description = plugin.description?.trim();
    const descriptionI18n = plugin.listing?.descriptionI18n;
    if (!category && !icon && !displayName && !displayNameI18n && !description && !descriptionI18n)
      continue;
    displayByPluginId.set(plugin.id, {
      ...displayByPluginId.get(plugin.id),
      ...(category ? { category } : {}),
      ...(icon ? { icon } : {}),
      ...(displayName ? { displayName } : {}),
      ...(displayNameI18n ? { displayNameI18n } : {}),
      ...(description ? { description } : {}),
      ...(descriptionI18n ? { descriptionI18n } : {}),
    });
  }
  return displayByPluginId;
}

// Identity/Capacity are clearly projected, leaving rootPath out (only the path inside runtime provenance is not agreed upon;
// icon/displayName(I18n)/description(I18n) are for display only and do not change identifiers; they only remind the contract.
function toReferenceCatalogEntry(
  entry: PluginReferenceCatalogEntry,
  displayByPluginId: ReadonlyMap<string, PluginReferenceListingDisplay>,
  includeCategory = false,
): OrvletPluginReferenceCatalogEntry {
  const display = displayByPluginId.get(entry.pluginId);
  return {
    ...(includeCategory ? { category: display?.category ?? "other" } : {}),
    pluginId: entry.pluginId,
    name: entry.name,
    marketplace: entry.marketplace,
    ...(display?.icon ? { icon: display.icon } : {}),
    ...(display?.displayName ? { displayName: display.displayName } : {}),
    ...(display?.displayNameI18n ? { displayNameI18n: display.displayNameI18n } : {}),
    ...(display?.description ? { description: display.description } : {}),
    ...(display?.descriptionI18n ? { descriptionI18n: display.descriptionI18n } : {}),
    enabled: entry.enabled,
    conflictingPluginIds: entry.conflictingPluginIds,
    skillQualifiedNames: entry.skillQualifiedNames,
    mcpServerNames: entry.mcpServerNames,
    subagentNames: entry.subagentNames ?? [],
    ...(entry.mentionItems?.length ? { mentionItems: entry.mentionItems } : {}),
  };
}
