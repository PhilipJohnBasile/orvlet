import type { OrvletPluginMarketplaceSummary } from "@orvlet/shared";

/**
 * Per-source status of the default marketplaces (specs/plugin-sources.md, "Default marketplaces").
 * Pure: derived from the marketplace summaries, the running operation and Work offline.
 */
export type DefaultMarketplaceState = "not-loaded" | "offline" | "fetching" | "ready" | "failed";

export interface DefaultMarketplaceStatus {
  id: string;
  name: string;
  state: DefaultMarketplaceState;
  pluginCount: number;
  /** The reason of a failed fetch. */
  reason?: string;
}

export function defaultMarketplaces(
  marketplaces: readonly OrvletPluginMarketplaceSummary[],
): OrvletPluginMarketplaceSummary[] {
  return marketplaces.filter((marketplace) => marketplace.isDefault === true);
}

/** A catalog is loaded once a refresh succeeded at least once (the registration itself loads nothing). */
export function isCatalogLoaded(marketplace: OrvletPluginMarketplaceSummary): boolean {
  return marketplace.lastUpdated !== undefined && marketplace.refreshFailure === undefined;
}

export function deriveDefaultMarketplaceStatuses(input: {
  marketplaces: readonly OrvletPluginMarketplaceSummary[];
  operationId: string | null;
  offline: boolean;
}): DefaultMarketplaceStatus[] {
  return defaultMarketplaces(input.marketplaces).map((marketplace): DefaultMarketplaceStatus => {
    const base = { id: marketplace.id, name: marketplace.name, pluginCount: marketplace.pluginCount };
    const fetching =
      !input.offline &&
      (input.operationId === `marketplace:update:${marketplace.id}` ||
        input.operationId === "marketplace:update:__all__");
    if (fetching) return { ...base, state: "fetching" };
    if (marketplace.refreshFailure) {
      return { ...base, state: "failed", reason: marketplace.refreshFailure.message };
    }
    if (isCatalogLoaded(marketplace)) return { ...base, state: "ready" };
    return { ...base, state: input.offline ? "offline" : "not-loaded" };
  });
}

/**
 * The default marketplaces whose catalog this visit should fetch: registered, not loaded, never
 * attempted since the marketplace was opened. Nothing is selected while Work offline is on.
 */
export function defaultCatalogsToFetch(input: {
  marketplaces: readonly OrvletPluginMarketplaceSummary[];
  attempted: ReadonlySet<string>;
  offline: boolean;
}): string[] {
  if (input.offline) return [];
  return defaultMarketplaces(input.marketplaces)
    .filter((marketplace) => !isCatalogLoaded(marketplace) && !input.attempted.has(marketplace.id))
    .map((marketplace) => marketplace.id);
}
