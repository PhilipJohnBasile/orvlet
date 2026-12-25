import type { OrvletPluginMarketplaceSummary } from "@orvlet/shared";

/**
 * Human-friendly display of a marketplace id:
 * Prefer the marketplace's display name, falling back to the raw id.
 * A pure function so the same name can be reused between the directory title bar and the installed source label.
 */
export function resolveMarketplaceDisplayName(
  marketplaceId: string,
  marketplaces: readonly OrvletPluginMarketplaceSummary[],
): string {
  const matched = marketplaces.find((marketplace) => marketplace.id === marketplaceId);
  return matched?.name ?? marketplaceId;
}
