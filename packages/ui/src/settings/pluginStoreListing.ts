import type {
  PluginStoreModeOrder,
  OrvletAvailablePluginSummary,
  OrvletInstalledPluginSummary,
  OrvletPluginInfo,
  OrvletPluginMarketplaceSummary,
  OrvletPluginStoreListing,
} from "@orvlet/shared";
import {
  sortPluginStoreEntries,
  compareDocumentPluginPriority,
  resolvePluginStoreCategory as resolveStoreCategory,
  FALLBACK_PLUGIN_STORE_CATEGORY as FALLBACK_CATEGORY,
  isInternalOfficialPluginId,
  isPublicStoreMarketplaceId,
  resolveLocalizedText,
  resolvePluginDisplayName,
  ORVLET_OFFICIAL_PLUGIN_MARKETPLACE_ID,
} from "@orvlet/shared";
import { pluginSearchMatches } from "@/settings/pluginSearch.js";

export {
  formatCanonicalPluginName,
  resolveLocalizedText,
  resolvePluginDisplayName,
} from "@orvlet/shared";

export { isTrustedImageUrl } from "@/lib/trustedImageUrl.js";
export { isPublicStoreMarketplaceId };

/**
 * Only allow names to be returned from directory entries for listing analysis.
 * Legacy marketplace payloads may lack a pluginId; continuing to join by same-name plugin
 * will hide third-party item marks and icons from another marketplace; the safety level is lower, so slug is more reliable.
 */
export function resolveUniquePluginListingByName(
  plugins: readonly Pick<OrvletAvailablePluginSummary, "name" | "listing">[],
  name: string,
): OrvletPluginStoreListing | undefined {
  const normalizedName = name.trim().toLocaleLowerCase();
  let match: OrvletPluginStoreListing | undefined;
  let count = 0;
  for (const plugin of plugins) {
    if (plugin.name.trim().toLocaleLowerCase() !== normalizedName) continue;
    count += 1;
    match = plugin.listing;
  }
  return count === 1 ? match : undefined;
}

/**
 * The store: joins the overview item list (listing/install mode), running plugin information (activation mode/components and
 * installed records (update logo/installation time)) by id into a single UI view model.
 */
export interface StorePluginItem {
  id: string;
  name: string;
  marketplace: string;
  installed: boolean;
  /** Deleted built-in plugins (restorable): the install button calls restoreBuiltin. */
  restorable: boolean;
  /** Installed but later removed from the marketplace; still runs and is managed, but is not updated. */
  orphaned: boolean;
  listing?: OrvletPluginStoreListing;
  summary?: OrvletAvailablePluginSummary;
  /** Running information (only present for installed plugins): activation mode, components, and fields returned by the manifest. */
  info?: OrvletPluginInfo;
  installedMeta?: OrvletInstalledPluginSummary;
}

export type PluginUpdateStatus = NonNullable<OrvletInstalledPluginSummary["updateStatus"]>;

export function isPluginUpdatePending(
  updateStatus: PluginUpdateStatus | undefined,
): updateStatus is Exclude<PluginUpdateStatus, "none"> {
  return updateStatus === "update-available" || updateStatus === "version-changed";
}

/**
 * Isolated plugins may keep their updateStatus from before the source was deleted; if every entry point only checks the cached status,
 * the details page would still show the Update button even when the menu has been disabled. The update capability must satisfy both "source exists" and "an update is available".
 */
export function canUpdatePluginItem(
  item: Pick<StorePluginItem, "installedMeta" | "orphaned"> | null | undefined,
): boolean {
  return Boolean(item && !item.orphaned && isPluginUpdatePending(item.installedMeta?.updateStatus));
}

export function resolveLocalizedList(
  locale: string,
  base: string[] | undefined,
  i18n: Record<string, string[]> | undefined,
): string[] | undefined {
  if (i18n) {
    const exact = i18n[locale];
    if (exact && exact.length > 0) return exact;
    const language = locale.split("-")[0];
    if (language) {
      const match = Object.entries(i18n).find(([key]) => key.split("-")[0] === language);
      if (match?.[1] && match[1].length > 0) return match[1];
    }
  }
  return base && base.length > 0 ? base : undefined;
}

export function resolveItemDisplayName(item: StorePluginItem, locale: string): string {
  return resolvePluginDisplayName(item, locale);
}

export function resolveItemDescription(item: StorePluginItem, locale: string): string | undefined {
  const base =
    item.summary?.description ?? item.info?.description ?? item.installedMeta?.description;
  return resolveLocalizedText(locale, base, item.listing?.descriptionI18n);
}

/** Display information for completion IDs of the management list and the store listing, avoiding the English manifest for localization. */
export function resolveManagedPluginDisplay(
  plugin: OrvletPluginInfo,
  item: StorePluginItem | undefined,
  locale: string,
): { name: string; description: string | undefined } {
  const matchingItem = item?.id === plugin.id ? item : undefined;
  return {
    name: resolvePluginDisplayName(matchingItem ?? plugin, locale),
    description: matchingItem ? resolveItemDescription(matchingItem, locale) : plugin.description,
  };
}

/** Known categories are displayed via i18n; unknown categories are shown as-is. No category → the "other" block (the last entry). */
export const KNOWN_CATEGORY_LABEL_IDS: Record<string, string> = {
  "developer-tools": "settings.plugins.store.category.developerTools",
  productivity: "settings.plugins.store.category.productivity",
  utilities: "settings.plugins.store.category.utilities",
  legal: "settings.plugins.store.category.legal",
  template: "settings.plugins.store.category.template",
  finance: "settings.plugins.store.category.finance",
  other: "settings.plugins.store.category.other",
};

export {
  FALLBACK_PLUGIN_STORE_CATEGORY as FALLBACK_CATEGORY,
  PLUGIN_STORE_CATEGORY_ORDER as KNOWN_CATEGORY_ORDER,
  resolvePluginStoreCategory as resolveStoreCategory,
} from "@orvlet/shared";

interface StoreCategoryGroup {
  category: string;
  items: StorePluginItem[];
}

/** Grouping for each individual marketplace: marketplace is the ordering key, title is the display name. */
export interface PersonalMarketplaceGroup {
  marketplace: string;
  title: string;
  items: StorePluginItem[];
}

const OFFICIAL_MARKETPLACE_ORDER: readonly string[] = [ORVLET_OFFICIAL_PLUGIN_MARKETPLACE_ID];

/**
 * Marketplace source ordering: official sources are fixed at the top; custom sources are re-ordered by latest update time, with un-updated ones at the bottom.
 * Localized names are also used to keep the bottom stable, preventing markets with persisted grouping history from drifting.
 */
export function sortMarketplaceSources(
  marketplaces: readonly OrvletPluginMarketplaceSummary[],
  locale: string,
): OrvletPluginMarketplaceSummary[] {
  const officialRank = new Map(OFFICIAL_MARKETPLACE_ORDER.map((id, index) => [id, index]));
  return marketplaces.toSorted((left, right) => {
    const leftRank = officialRank.get(left.id);
    const rightRank = officialRank.get(right.id);
    if (leftRank !== undefined || rightRank !== undefined) {
      if (leftRank === undefined) return 1;
      if (rightRank === undefined) return -1;
      return leftRank - rightRank;
    }

    const leftAt = left.lastUpdated ?? "";
    const rightAt = right.lastUpdated ?? "";
    if (leftAt !== rightAt) return rightAt.localeCompare(leftAt);
    const byName = left.name.localeCompare(right.name, locale);
    return byName !== 0 ? byName : left.id.localeCompare(right.id, locale);
  });
}

/**
 * Grouping for each marketplace segment: reverse-sorted by lastUpdated — recently updated/added markets go to the top,
 * so users who just added one can see it at a glance; items without lastUpdated (bundled seeds and those never updated)
 * go to the bottom, and when all are missing the bottom is stabilized by name; ISO lexicographic order matches time order.
 */
export function sortPersonalMarketplaceGroups(
  groups: PersonalMarketplaceGroup[],
  marketplaces: readonly OrvletPluginMarketplaceSummary[],
  locale: string,
): PersonalMarketplaceGroup[] {
  const lastUpdatedById = new Map(
    marketplaces.flatMap((marketplace) =>
      marketplace.lastUpdated ? ([[marketplace.id, marketplace.lastUpdated]] as const) : [],
    ),
  );
  return groups.toSorted((left, right) => {
    const leftAt = lastUpdatedById.get(left.marketplace) ?? "";
    const rightAt = lastUpdatedById.get(right.marketplace) ?? "";
    // The empty string sorts before any timestamp in lexicographic order, so reverse ordering naturally puts items with no time at the bottom.
    if (leftAt !== rightAt) return rightAt.localeCompare(leftAt);
    return left.title.localeCompare(right.title, locale);
  });
}

/**
 * Merge data from the overview into the store's collection items.
 * Item universe = availablePlugins ∪ restorableBuiltins ∪ actually installed packages (covered inline/orphaned).
 */
export function buildStoreItems(input: {
  marketplaces: OrvletPluginMarketplaceSummary[];
  marketplaceAvailabilityKnown: boolean;
  availablePlugins: OrvletAvailablePluginSummary[];
  installedPlugins: OrvletInstalledPluginSummary[];
  plugins: OrvletPluginInfo[];
  restorableBuiltins: OrvletAvailablePluginSummary[];
}): StorePluginItem[] {
  const infoById = new Map(input.plugins.map((plugin) => [plugin.id, plugin]));
  const metaById = new Map(input.installedPlugins.map((item) => [item.id, item]));
  const marketplaceIds = new Set(input.marketplaces.map((item) => item.id));
  const items = new Map<string, StorePluginItem>();

  for (const summary of input.availablePlugins) {
    const info = infoById.get(summary.id);
    items.set(summary.id, {
      id: summary.id,
      name: summary.name,
      marketplace: summary.marketplace,
      installed:
        info?.packageStatus === "missing" ? false : summary.installed || info !== undefined,
      restorable: false,
      orphaned: false,
      ...(summary.listing ? { listing: summary.listing } : {}),
      summary,
      ...(info ? { info } : {}),
      ...(metaById.get(summary.id) ? { installedMeta: metaById.get(summary.id) } : {}),
    });
  }
  for (const summary of input.restorableBuiltins) {
    const existing = items.get(summary.id);
    if (existing) {
      // The combined display mode appears in both the full catalog and the restorable list: only when no actual entry exists
      // Marketplace ownership is overridden by restorable. if installed/installedMeta/info
      // An installed catalog entry with the same id is the user's own; it must be kept installed to avoid a Restore error on the detail page.
      const hasMarketplaceOwnership =
        existing.installed || existing.installedMeta !== undefined || existing.info !== undefined;
      if (hasMarketplaceOwnership) continue;
      items.set(summary.id, {
        ...existing,
        installed: false,
        restorable: true,
        ...(existing.listing || summary.listing
          ? { listing: existing.listing ?? summary.listing }
          : {}),
        ...(existing.summary ? {} : { summary }),
      });
      continue;
    }
    items.set(summary.id, {
      id: summary.id,
      name: summary.name,
      marketplace: summary.marketplace,
      installed: false,
      restorable: true,
      orphaned: false,
      ...(summary.listing ? { listing: summary.listing } : {}),
      summary,
    });
  }
  // The plugins are found when running, but not in any directory ( inline, The remains of the market being removed installed) will also be seen/can be searched.
  for (const info of input.plugins) {
    if (items.has(info.id)) continue;
    // Old Plugins Divided/After the dropdown, the configuration will still generate a failure pack diagnosis; it is not installable directory source.
    // Preserve the original plugins To set page diagnosis, but not generate the store installation entrance; there is a directory/The reset source item has been preserved above.
    if (info.packageStatus === "missing") continue;
    items.set(info.id, {
      id: info.id,
      name: info.name,
      marketplace: info.marketplace,
      installed: true,
      restorable: false,
      // Lack of catalogue items is not equal to Marketplace Source already deleted, overview The source of failure is unknown.
      // official/inline Plugins cannot be driven to isolated installation by a directory failure.
      orphaned:
        input.marketplaceAvailabilityKnown &&
        info.source === "cache" &&
        !marketplaceIds.has(info.marketplace),
      info,
      ...(metaById.get(info.id) ? { installedMeta: metaById.get(info.id) } : {}),
    });
  }
  // Internal runtime hosts (node-repl-host) are enabled for other plugins and are never listed.
  return [...items.values()].filter((item) => !isInternalOfficialPluginId(item.id));
}

export function groupItemsByCategory(
  items: StorePluginItem[],
  locale: string,
  order?: PluginStoreModeOrder,
): StoreCategoryGroup[] {
  const groups = new Map<string, StorePluginItem[]>();
  const sorted = sortPluginStoreEntries(
    items,
    (item) => ({
      id: item.id,
      category: item.listing?.category,
      displayName: resolveItemDisplayName(item, locale),
    }),
    locale,
    order,
  );
  for (const item of sorted) {
    const category = resolveStoreCategory(item.listing?.category) ?? FALLBACK_CATEGORY;
    const group = groups.get(category) ?? [];
    group.push(item);
    groups.set(category, group);
  }
  return [...groups.entries()].map(([category, items]) => ({ category, items }));
}

export function storeItemMatches(item: StorePluginItem, keyword: string, locale: string): boolean {
  return pluginSearchMatches(
    keyword,
    [
      item.name,
      item.id,
      item.marketplace,
      resolveItemDisplayName(item, locale),
      resolveItemDescription(item, locale) ?? "",
      item.listing?.category ?? "",
      item.listing?.author ?? "",
    ],
    [item.name, item.listing?.displayName, ...Object.values(item.listing?.displayNameI18n ?? {})],
  );
}

/**
 * Installed icon bar ranking: official document plugins priority, the rest built-in/inline Stable order by name;
 * Market install plugins are then rearranged according to the time of installation, and at the same time rearrangated according to the name.
 */
export function sortInstalledStripItems(
  items: StorePluginItem[],
  locale: string,
): StorePluginItem[] {
  return items.toSorted((left, right) => {
    const documentPriority = compareDocumentPluginPriority(left.id, right.id);
    if (documentPriority !== 0) return documentPriority;

    const leftIsBuiltin = Boolean(left.info && left.info.source !== "cache");
    const rightIsBuiltin = Boolean(right.info && right.info.source !== "cache");
    if (leftIsBuiltin !== rightIsBuiltin) return leftIsBuiltin ? -1 : 1;

    const compareByName = () =>
      resolveItemDisplayName(left, locale).localeCompare(
        resolveItemDisplayName(right, locale),
        locale,
      );
    if (leftIsBuiltin) return compareByName();

    const leftAt = left.installedMeta?.installedAt ?? "";
    const rightAt = right.installedMeta?.installedAt ?? "";
    if (leftAt !== rightAt) return rightAt.localeCompare(leftAt);
    return compareByName();
  });
}
