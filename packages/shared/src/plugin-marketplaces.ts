export interface DefaultPluginMarketplace {
  id: string;
  source: string;
  name: string;
  description: string;
  pluginCount: number;
  lastUpdated?: string;
}

export const ORVLET_OFFICIAL_PLUGIN_MARKETPLACE_ID = "orvlet-plugins-official";

/**
 * Default-enabled bundled plugins, shared by the three Settings resource views. It must match the
 * definitions marked `defaultEnabled` in bootstrap's official-plugin-definitions.ts; a test compares
 * the two (apps/orvlet-cli/packages/bootstrap/test/official-plugins.test.ts).
 */
export const DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "browser-use@orvlet-plugins-official",
  // The node_repl host is not listed and contributes no skill, command or subagent, but it must
  // always be enabled: Browser Use registers node_repl from it.
  "node-repl-host@orvlet-plugins-official",
  "orvlet-guide@orvlet-plugins-official",
]);

/**
 * Official runtime hosts that are enabled for other plugins but are not user-facing. Listing code
 * (marketplace and plugin management) omits them; their manifests and enablement are unchanged.
 */
export const INTERNAL_OFFICIAL_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "node-repl-host@orvlet-plugins-official",
]);

export function isInternalOfficialPluginId(id: string): boolean {
  return INTERNAL_OFFICIAL_PLUGIN_IDS.has(id);
}

export const DEFAULT_PLUGIN_MARKETPLACES: DefaultPluginMarketplace[] = [];

// The "Open" store is just one Orvlet official market id; Integrable and CDN no longer have separate identities.
export const PUBLIC_STORE_MARKETPLACE_IDS = [ORVLET_OFFICIAL_PLUGIN_MARKETPLACE_ID] as const;

export function isPublicStoreMarketplaceId(id: string): boolean {
  return (PUBLIC_STORE_MARKETPLACE_IDS as readonly string[]).includes(id);
}
