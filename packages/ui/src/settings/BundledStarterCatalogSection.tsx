/**
 * Included with Orvlet (specs/cross-editor-compatibility.md, "Default-populated marketplace"):
 * renders exactly `listBundledStarterCatalog()` — built-in themes and default clips that already
 * ship in this repository, plus the static suggested-source list. Rendering and searching make
 * no network request and add no source; a suggested source's Add button is the only network
 * operation and uses the ordinary add-source path. Nothing beyond the catalog output is shown.
 */
import { useMemo, useState } from "react";
import { Check, Plus } from "lucide-react";
import {
  isSuggestedSourceRegistered,
  SUGGESTED_PLUGIN_SOURCES,
  type OrvletPluginMarketplaceSummary,
} from "@orvlet/shared";
import {
  listBundledStarterCatalog,
  searchBundledStarterCatalog,
  type BundledStarterCatalogEntry,
  type BundledStarterCatalogKind,
} from "@orvlet/shared/cross-editor-catalog";
import { Button } from "@/components/ui/button.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { resolveThemeStageBackdropUrl } from "@/lib/themeBackdrops.js";
import { SettingsSearchInput } from "@/settings/SettingsSearchInput.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";

const GROUP_TITLES: Record<BundledStarterCatalogKind, string> = {
  "bundled-theme": "Color themes included with Orvlet",
  "bundled-clip": "Clips (snippets) included with Orvlet",
  "suggested-source": "Suggested sources — not loaded",
  "editor-registry": "Other editors' open registries — not loaded",
  "curated-listing": "Starter picks from open registries — not loaded",
};

const GROUP_NOTES: Record<BundledStarterCatalogKind, string> = {
  "bundled-theme":
    "Already on this computer, included with no download (Bundled with Orvlet · Permissions: None). Each theme changes colors only, with light and dark workspace backdrops — pick one in Settings → Appearance → Color theme.",
  "bundled-clip":
    "Already on this computer. Insert them from the clip picker; inserting never runs a clip.",
  "suggested-source":
    "Listed from data bundled with Orvlet; nothing has been downloaded. Pressing Add is the network operation and installs nothing by itself.",
  "editor-registry":
    "Listed from data bundled with Orvlet; nothing has been downloaded. Search them where they are used; only the add-on files Orvlet can translate are read, never extension code.",
  "curated-listing":
    "A short, dated list of named add-ons from the MCP Registry and Open VSX with permissive licenses, pinned to exact versions. Nothing has been downloaded; each one installs only through the path shown, after its own review.",
};

export function BundledStarterCatalogSectionView({
  entries,
  marketplaces,
  operationId,
  onAddSuggestedSource,
}: {
  entries: readonly BundledStarterCatalogEntry[];
  marketplaces: OrvletPluginMarketplaceSummary[];
  operationId: string | null;
  onAddSuggestedSource: (source: string) => void;
}) {
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const [query, setQuery] = useState("");
  const shown = useMemo(() => searchBundledStarterCatalog(entries, query), [entries, query]);
  const groups = useMemo(() => {
    const byKind = new Map<BundledStarterCatalogKind, BundledStarterCatalogEntry[]>();
    for (const entry of shown) {
      const group = byKind.get(entry.kind) ?? [];
      group.push(entry);
      byKind.set(entry.kind, group);
    }
    return [...byKind.entries()];
  }, [shown]);
  const suggestionByEntryId = useMemo(
    () => new Map(SUGGESTED_PLUGIN_SOURCES.map((source) => [`source:${source.id}`, source])),
    [],
  );

  return (
    <section className="flex flex-col gap-3 border-t border-border/75 pt-6" data-testid="bundled-starter-catalog">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-ui-lg font-medium text-foreground">Included with Orvlet</h2>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Built into Orvlet — showing or searching it downloads nothing. Add suggested sources only when you want them.
          </p>
        </div>
        <SettingsSearchInput
          data-testid="bundled-starter-catalog-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Filter included items"
          placeholder="Filter included…"
          className="h-7 w-full sm:w-48"
        />
      </div>
      {groups.length === 0 ? (
        <p className="border-y border-border/75 py-3 text-ui-base text-foreground-subtle">
          Nothing included matches that search.
        </p>
      ) : null}
      {groups.map(([kind, groupEntries]) => (
        <div
          key={kind}
          className="flex flex-col gap-1"
          data-testid="bundled-starter-catalog-group"
          data-catalog-kind={kind}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-0.5">
              <h3 className="text-ui-base font-medium text-foreground">{GROUP_TITLES[kind]}</h3>
              <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">{GROUP_NOTES[kind]}</p>
            </div>
            {kind === "bundled-theme" && openSettingsTab ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setPendingSettingsSectionIntent("appearance");
                  openSettingsTab();
                }}
              >
                Open Appearance
              </Button>
            ) : null}
          </div>
          <ul
            className={
              kind === "bundled-theme"
                ? "grid grid-cols-1 gap-1 sm:grid-cols-2 lg:grid-cols-3"
                : "flex flex-col"
            }
          >
            {groupEntries.map((entry) => {
              const suggestion =
                entry.kind === "suggested-source" ? suggestionByEntryId.get(entry.id) : undefined;
              const added = suggestion
                ? isSuggestedSourceRegistered(suggestion, marketplaces)
                : false;
              const bundledThemeId =
                entry.kind === "bundled-theme" && entry.id.startsWith("theme:")
                  ? entry.id.slice("theme:".length)
                  : null;
              const showLicense =
                Boolean(entry.license) &&
                entry.license!.trim().toLowerCase() !== entry.source.trim().toLowerCase();
              const isStandardBundledTheme =
                Boolean(bundledThemeId) &&
                entry.source === "Bundled with Orvlet" &&
                entry.permissions === "None" &&
                !showLicense;
              const metaParts = [
                entry.source,
                entry.license ? `License: ${entry.license}` : null,
                `Permissions: ${entry.permissions}`,
              ].filter(Boolean);
              return (
                <li
                  key={entry.id}
                  className={
                    isStandardBundledTheme
                      ? "flex items-center gap-3 rounded-lg px-2 py-1.5"
                      : suggestion
                        ? "flex items-start gap-3 rounded-lg px-2 py-2 hover:bg-hover"
                        : "flex items-start gap-3 rounded-lg px-2 py-2"
                  }
                  data-testid="bundled-starter-catalog-entry"
                  data-catalog-entry-id={entry.id}
                >
                  {bundledThemeId ? (
                    <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
                      <img
                        src={resolveThemeStageBackdropUrl(bundledThemeId, "light")}
                        alt=""
                        className="h-7 w-11 rounded-md border border-input-border/80 object-cover object-bottom"
                      />
                      <img
                        src={resolveThemeStageBackdropUrl(bundledThemeId, "dark")}
                        alt=""
                        className="h-7 w-11 rounded-md border border-input-border/80 object-cover object-bottom"
                      />
                    </span>
                  ) : null}
                  {isStandardBundledTheme ? (
                    <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground">
                      {entry.name}
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui-base font-medium text-foreground">
                        {entry.name}
                        <span className="text-ui-sm font-normal text-foreground-subtlest">
                          {" "}
                          ·{" "}
                          {entry.kind === "suggested-source" ||
                          entry.kind === "editor-registry" ||
                          entry.kind === "curated-listing"
                            ? "Not loaded"
                            : "Included — no download"}
                        </span>
                      </span>
                      <span className="block text-ui-sm text-foreground-subtle">{entry.detail}</span>
                      <span className="block text-ui-sm text-foreground-subtle">
                        {metaParts.join(" · ")}
                      </span>
                    </span>
                  )}
                  {suggestion ? (
                    added ? (
                      <Button type="button" variant="ghost" size="sm" disabled>
                        <Check data-icon="inline-start" aria-hidden="true" />
                        Added
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={
                          operationId !== null && operationId.startsWith("marketplace:add:")
                        }
                        data-testid="bundled-starter-catalog-add"
                        data-catalog-entry-id={entry.id}
                        onClick={() => onAddSuggestedSource(suggestion.source)}
                      >
                        <Plus data-icon="inline-start" aria-hidden="true" />
                        Add
                      </Button>
                    )
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}

/** The starter catalog from bundled data only; no file or network access to render it. */
export function BundledStarterCatalogSection({
  marketplaces,
  operationId,
  onAddSuggestedSource,
}: {
  marketplaces: OrvletPluginMarketplaceSummary[];
  operationId: string | null;
  onAddSuggestedSource: (source: string) => void;
}) {
  const entries = useMemo(() => listBundledStarterCatalog(), []);
  return (
    <BundledStarterCatalogSectionView
      entries={entries}
      marketplaces={marketplaces}
      operationId={operationId}
      onAddSuggestedSource={onAddSuggestedSource}
    />
  );
}
