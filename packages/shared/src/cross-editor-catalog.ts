/**
 * Bundled starter catalog (specs/cross-editor-compatibility.md, "Default-populated marketplace").
 * Pure: enumerates only content that already ships in this repository (built-in themes, default
 * clips) plus the static suggested-source and open editor-registry lists, each with source,
 * license, translation status and permissions. Reads no file, makes no request, adds no source
 * and runs nothing.
 */
import { BUILT_IN_THEME_DEFINITIONS } from "./color-themes.js";
import { DEFAULT_CONTEXTUAL_CLIPS } from "./contextualClips.js";
import type { CrossEditorStatus } from "./cross-editor-translation.js";
import { SUGGESTED_PLUGIN_SOURCES } from "./plugin-suggested-sources.js";
import {
  CURATED_LISTINGS_SNAPSHOT_DATE,
  CURATED_STARTER_LISTINGS,
  isCuratedListingLicenseAllowed,
} from "./curated-starter-listings.js";

export type BundledStarterCatalogKind =
  | "bundled-theme"
  | "bundled-clip"
  | "suggested-source"
  | "editor-registry"
  | "curated-listing";

/**
 * Open, published registries of other editors' add-ons that Orvlet can search on an explicit
 * user action and translate from (specs/cross-editor-compatibility.md, "Open VSX color themes").
 * Static data: listing them makes no request. Vendor-operated marketplaces whose terms restrict
 * use to their own products are deliberately not listed.
 */
export const EDITOR_ADDON_REGISTRIES: readonly BundledStarterCatalogEntry[] = [
  {
    id: "registry:open-vsx-themes",
    kind: "editor-registry",
    name: "Open VSX color themes",
    source: "Eclipse Foundation — open-vsx.org",
    license: "Each extension keeps its own license, shown before you use a theme",
    status: "translatable",
    permissions:
      "None until you search; searching and Get themes are the network operations, and only color-theme files are read",
    detail:
      "VS Code-format color themes from the open Open VSX registry. Find them in Settings → Appearance → Color theme → Find on Open VSX; each translates into an Orvlet theme for review. Extension code is never extracted or run.",
  },
  {
    id: "registry:open-vsx-icon-themes",
    kind: "editor-registry",
    name: "Open VSX file icon themes",
    source: "Eclipse Foundation — open-vsx.org",
    license: "Each extension keeps its own license, shown before you install",
    status: "translatable",
    permissions:
      "None until you search; searching and Review are the network operations, and only the icon theme and the images it references are read",
    detail:
      "VS Code-format file icon themes. Find them in Plugins → Import from another editor → Open VSX; image icons install as an Orvlet file-tree icon theme you then choose. Extension code is never extracted or run.",
  },
  {
    id: "registry:open-vsx-languages",
    kind: "editor-registry",
    name: "Open VSX languages and syntax grammars",
    source: "Eclipse Foundation — open-vsx.org",
    license: "Each extension keeps its own license, shown before you install",
    status: "translatable",
    permissions:
      "None until you search; searching and Review are the network operations, and only declared grammar files are read",
    detail:
      "TextMate grammars with their declared languages. Find them in Plugins → Import from another editor → Open VSX; each installs as an Orvlet syntax grammar (data only, highlighted in an isolated worker). Extension code and language servers are never extracted or run.",
  },
  {
    id: "registry:open-vsx-snippets",
    kind: "editor-registry",
    name: "Open VSX snippets",
    source: "Eclipse Foundation — open-vsx.org",
    license: "Each extension keeps its own license, shown before you save",
    status: "translatable",
    permissions:
      "None until you search; searching and Review are the network operations, and only declared snippet files are read",
    detail:
      "VS Code-format snippet collections. Find them in Plugins → Import from another editor → Open VSX; each snippet becomes an Orvlet clip after review, and inserting a clip never runs it.",
  },
  {
    id: "registry:open-vsx-keymaps",
    kind: "editor-registry",
    name: "Open VSX keymaps",
    source: "Eclipse Foundation — open-vsx.org",
    license: "Each extension keeps its own license, shown before you apply",
    status: "translatable",
    permissions:
      "None until you search; searching and Review are the network operations, and only the manifest's keybindings are read",
    detail:
      "VS Code-format keymap extensions. Find them in Plugins → Import from another editor → Open VSX; bindings for commands with an Orvlet equivalent become shortcuts after review, and the rest are listed.",
  },
];

export interface BundledStarterCatalogEntry {
  id: string;
  kind: BundledStarterCatalogKind;
  name: string;
  source: string;
  license: string;
  status: CrossEditorStatus;
  permissions: string;
  detail: string;
}

/**
 * The default-populated catalog: exactly the content that already ships in this repository
 * (built-in themes, default clips) plus the static suggested-source list, each with source,
 * license, translation status and permissions. Reads no file, makes no request, adds no source.
 */
export function listBundledStarterCatalog(): BundledStarterCatalogEntry[] {
  const entries: BundledStarterCatalogEntry[] = [];
  for (const theme of Object.values(BUILT_IN_THEME_DEFINITIONS)) {
    entries.push({
      id: `theme:${theme.id}`,
      kind: "bundled-theme",
      name: theme.name,
      source: "Bundled with Orvlet",
      license: "Bundled with Orvlet",
      status: "usable-now",
      permissions: "None",
      detail: "A built-in Orvlet color theme; applying it only changes colors.",
    });
  }
  for (const clip of DEFAULT_CONTEXTUAL_CLIPS) {
    entries.push({
      id: `clip:${clip.id}`,
      kind: "bundled-clip",
      name: clip.title,
      source: "Bundled with Orvlet",
      license: "Bundled with Orvlet",
      status: "usable-now",
      permissions: "None; inserting a clip never runs it",
      detail: [
        "A default Orvlet clip (snippet).",
        clip.trigger ? `Trigger ${clip.trigger}.` : undefined,
        clip.language ? `Language ${clip.language}.` : undefined,
      ]
        .filter(Boolean)
        .join(" "),
    });
  }
  for (const source of SUGGESTED_PLUGIN_SOURCES) {
    entries.push({
      id: `source:${source.id}`,
      kind: "suggested-source",
      name: source.name,
      source: `${source.publisher} — ${source.source}`,
      license: source.license,
      status: "metadata-only",
      permissions:
        "None until you press Add; adding is the network operation and installs nothing by itself",
      detail: source.description,
    });
  }
  entries.push(...EDITOR_ADDON_REGISTRIES.map((entry) => ({ ...entry })));
  for (const listing of CURATED_STARTER_LISTINGS) {
    if (!isCuratedListingLicenseAllowed(listing.license)) continue;
    entries.push({
      id: listing.id,
      kind: "curated-listing",
      name: `${listing.name} ${listing.version}`,
      source:
        listing.registry === "mcp-registry"
          ? `MCP Registry — ${listing.identifier}${listing.package ? ` (${listing.package.registryType} ${listing.package.identifier})` : ""}`
          : `Open VSX — ${listing.identifier}`,
      license: `${listing.license} (declared by the registry for this version on ${CURATED_LISTINGS_SNAPSHOT_DATE})`,
      status: listing.status,
      permissions: listing.permissions,
      detail: `${listing.what} Install: ${listing.installVia}.`,
    });
  }
  return entries;
}

/**
 * Filters already-listed catalog entries in memory (name, source, license, detail). Pure: a
 * marketplace search over the starter catalog reads no file and makes no request.
 */
export function searchBundledStarterCatalog(
  entries: readonly BundledStarterCatalogEntry[],
  query: string,
): BundledStarterCatalogEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter((entry) =>
    [entry.name, entry.source, entry.license, entry.detail, entry.kind]
      .join("\n")
      .toLowerCase()
      .includes(needle),
  );
}
