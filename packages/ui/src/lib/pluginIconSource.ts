import { bundledPluginGlyphUrl } from "@/lib/bundledPluginGlyphs.js";
import { isTrustedImageUrl } from "@/lib/trustedImageUrl.js";

const OFFICIAL_PLUGIN_ICON_BY_ID: Readonly<Record<string, string>> = {
  "documents@orvlet-plugins-official": bundledPluginGlyphUrl("documents"),
  "image-search@orvlet-plugins-official": bundledPluginGlyphUrl("imageSearch"),
  "pdf@orvlet-plugins-official": bundledPluginGlyphUrl("pdf"),
  "plugin-creator@orvlet-plugins-official": bundledPluginGlyphUrl("pluginCreator"),
  "presentations@orvlet-plugins-official": bundledPluginGlyphUrl("presentations"),
  "spreadsheets@orvlet-plugins-official": bundledPluginGlyphUrl("spreadsheets"),
};

const TRUSTED_BUNDLED_PLUGIN_ICONS = new Set(Object.values(OFFICIAL_PLUGIN_ICON_BY_ID));

/** Analyze the client’s own icons in full identity, avoiding the store, candidates and messages to maintain different exceptions. */
export function resolvePluginIconSource(
  pluginId: string | undefined,
  icon?: string,
): string | undefined {
  if (pluginId) {
    const bundledIcon = OFFICIAL_PLUGIN_ICON_BY_ID[pluginId];
    if (bundledIcon) return bundledIcon;
  }
  return isTrustedImageUrl(icon) ? icon : undefined;
}

/** Session Projects have completed identity matching; only release fixed packaging resources, not release arbitrary local URL. */
export function isTrustedPluginIconSource(icon: string | undefined): icon is string {
  return Boolean(icon && TRUSTED_BUNDLED_PLUGIN_ICONS.has(icon)) || isTrustedImageUrl(icon);
}
