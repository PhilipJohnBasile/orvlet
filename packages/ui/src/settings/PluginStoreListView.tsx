import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
/* eslint-disable max-lines -- Shop list page put the title/Searching/It is installed/openly-The individual section/Classification cluster is aggregated into a consistent browsing page, dispersed rather than difficult to maintain 1:1 The arrangement. */
import { useMemo, useState } from "react";
import { Download, Loader2, Settings2 } from "lucide-react";
import type { PluginStoreOrder, OrvletPluginMarketplaceSummary } from "@orvlet/shared";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE_ID } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Skeleton } from "@/components/ui/skeleton.js";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { PluginStoreAvatar } from "@/settings/PluginStoreAvatar.js";
import { PluginStoreCard, type PluginStoreActions } from "@/settings/PluginStoreCard.js";
import { SettingsSearchInput } from "@/settings/SettingsSearchInput.js";
import {
  FALLBACK_CATEGORY,
  KNOWN_CATEGORY_LABEL_IDS,
  canUpdatePluginItem,
  groupItemsByCategory,
  isPublicStoreMarketplaceId,
  resolveItemDescription,
  resolveItemDisplayName,
  sortInstalledStripItems,
  sortPersonalMarketplaceGroups,
  storeItemMatches,
  type PersonalMarketplaceGroup,
  type StorePluginItem,
} from "@/settings/pluginStoreListing.js";
import { resolveMarketplaceDisplayName } from "@/settings/pluginSourceLabel.js";
import { usePluginSearchPinyinVersion } from "@/settings/usePluginSearchPinyinVersion.js";

// Classification/The market grouping manually collects the number of exhibitions; default full exhibition, avoiding the less plugins being automatically hidden.
const CATEGORY_VISIBLE_LIMIT = 6;
const RETIRED_STORE_PLUGIN_ID = `restore-legacy-sessions@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE_ID}`;

export type PluginStoreSegment = "public" | "personal";

export function PluginStoreListView({
  items: allItems,
  order,
  marketplaces,
  actions,
  loading,
  query,
  onQueryChange,
  segment,
  onSegmentChange,
  onOpenManage,
  onBrowseSuggestedSources,
}: {
  items: StorePluginItem[];
  order?: PluginStoreOrder | null;
  marketplaces: OrvletPluginMarketplaceSummary[];
  actions: PluginStoreActions;
  loading: boolean;
  query: string;
  onQueryChange: (query: string) => void;
  segment: PluginStoreSegment;
  onSegmentChange: (segment: PluginStoreSegment) => void;
  onOpenManage: () => void;
  onBrowseSuggestedSources?: () => void;
}) {
  const { intl, locale } = useOrvletIntl();
  const isOfficeMode = useIsOfficeMode();
  const modeOrder = isOfficeMode ? order?.work : order?.code;
  const keyword = query.trim().toLowerCase();
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  // Old version of the session recover entrance out of the market; unified filtering all browsing projections, old cache/The elected cannot be re-revealed.
  // Complete ID Only the official plugin, the plugin management page continues to use the original item management has been installed.
  const items = useMemo(
    () => allItems.filter((item) => item.id !== RETIRED_STORE_PLUGIN_ID),
    [allItems],
  );

  // Plugins whose declared relevance signals match this folder are pinned above the catalog and
  // labelled (specs/plugin-recommendations.md, "Suggested for this folder").
  const suggestedItems = useMemo(
    () => items.filter((item) => !item.installed && (item.summary?.suggestedForFolder?.length ?? 0) > 0),
    [items],
  );

  const installedItems = useMemo(
    () =>
      sortInstalledStripItems(
        items.filter((item) => item.installed),
        locale,
      ),
    [items, locale],
  );
  const publicItems = useMemo(
    () => items.filter((item) => isPublicStoreMarketplaceId(item.marketplace)),
    [items],
  );
  const personalItems = useMemo(
    () => items.filter((item) => !isPublicStoreMarketplaceId(item.marketplace)),
    [items],
  );

  const resolveCategoryLabel = useMemo(() => {
    return (category: string): string => {
      const labelId = KNOWN_CATEGORY_LABEL_IDS[category];
      return labelId ? intl.formatMessage({ id: labelId }) : category;
    };
  }, [intl]);

  const categoryGroups = useMemo(
    () => groupItemsByCategory(publicItems.filter((item) => !item.installed), locale, modeOrder),
    [locale, publicItems, modeOrder],
  );

  // Individual segments: according to market segments, the latest updated market rank first (see sortPersonalMarketplaceGroups).
  const personalGroups = useMemo(() => {
    const groups = new Map<string, StorePluginItem[]>();
    for (const item of personalItems) {
      const group = groups.get(item.marketplace) ?? [];
      group.push(item);
      groups.set(item.marketplace, group);
    }
    const titled: PersonalMarketplaceGroup[] = [...groups.entries()].map(
      ([marketplace, groupItems]) => ({
        marketplace,
        title: resolveMarketplaceDisplayName(marketplace, marketplaces),
        items: groupItems.toSorted((left, right) =>
          resolveItemDisplayName(left, locale).localeCompare(
            resolveItemDisplayName(right, locale),
            locale,
          ),
        ),
      }),
    );
    return sortPersonalMarketplaceGroups(titled, marketplaces, locale);
  }, [intl, locale, marketplaces, personalItems]);

  const pinyinVersion = usePluginSearchPinyinVersion();
  const searchResults = useMemo(() => {
    void pinyinVersion;
    if (!keyword) return [];
    return items
      .filter((item) => storeItemMatches(item, keyword, locale))
      .toSorted((left, right) =>
        resolveItemDisplayName(left, locale).localeCompare(
          resolveItemDisplayName(right, locale),
          locale,
        ),
      );
  }, [items, keyword, locale, pinyinVersion]);

  const toggleGroup = (key: string) => {
    setExpandedGroups((current) => ({ ...current, [key]: !(current[key] ?? true) }));
  };

  return (
    <div className="space-y-8" data-testid="plugin-store-list">
      {/* Installed plugins: clean 2-column row cards above the catalog when not actively searching. */}
      {!keyword && installedItems.length > 0 ? (
        <section data-testid="plugin-store-installed-strip" className="space-y-3 border-t border-border/75 pt-6">
          <div className="flex items-center justify-between">
            <h2 className="text-ui-lg font-medium text-foreground">
              {intl.formatMessage({
                id: "settings.plugins.store.installedStrip",
              })}
            </h2>
            <ControlHintTooltip
              title={intl.formatMessage({
                id: "settings.plugins.store.manageInstalled",
              })}
            >
              <Button
                type="button"
                data-testid="plugin-store-manage-open"
                variant="ghost"
                size="sm"
                aria-label={intl.formatMessage({
                  id: "settings.plugins.store.manageInstalled",
                })}
                onClick={onOpenManage}
              >
                <Settings2 className="size-3.5" aria-hidden="true" />
                <span>Manage</span>
              </Button>
            </ControlHintTooltip>
          </div>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {installedItems.map((item) => {
              const displayName = resolveItemDisplayName(item, locale);
              const updating = actions.operationId === `plugin:update:${item.id}`;
              const hasUpdate = canUpdatePluginItem(item);
              const description = resolveItemDescription(item, locale)?.trim() || (hasUpdate ? "Update available" : "Installed");
              return (
                <div
                  key={item.id}
                  className="relative flex min-w-0 items-start gap-3 rounded-xl border border-card-border bg-card px-3 py-2.5 transition-colors hover:bg-surface-hover"
                >
                  <button
                    type="button"
                    data-testid="plugin-store-installed-item"
                    data-plugin-id={item.id}
                    aria-label={displayName}
                    className="flex min-w-0 flex-1 items-start gap-3 rounded-lg text-left"
                    onClick={() => actions.onOpenDetail(item.id)}
                  >
                    <PluginStoreAvatar item={item} className="mt-0.5 size-9 shrink-0" />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-ui-base font-medium text-foreground" title={displayName}>
                        {displayName}
                      </span>
                      <span className="line-clamp-3 text-ui-sm leading-5 text-foreground-subtle">
                        {description}
                      </span>
                    </span>
                  </button>
                  {hasUpdate ? (
                    <button
                      type="button"
                      data-testid="plugin-store-installed-item-update"
                      data-plugin-id={item.id}
                      aria-label={intl.formatMessage({ id: "settings.plugins.detail.update" })}
                      className="flex size-7 shrink-0 items-center justify-center rounded-md bg-success/15 text-success transition-colors hover:bg-success/25 disabled:opacity-60"
                      disabled={actions.operationId !== null}
                      onClick={(event) => {
                        event.stopPropagation();
                        actions.onUpdate(item.id);
                      }}
                    >
                      {updating ? (
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Download className="size-3.5" aria-hidden="true" />
                      )}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {!keyword && suggestedItems.length > 0 ? (
        <StoreSection title={intl.formatMessage({ id: "settings.plugins.store.suggestedForFolder" })}>
          <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2" data-testid="plugin-store-suggested-for-folder">
            {suggestedItems.map((item) => (
              <div key={item.id} data-testid="plugin-store-suggested-item" data-plugin-id={item.id}>
                <PluginStoreCard item={item} actions={actions} locale={locale} />
                <p className="px-2 pb-2 text-ui-sm text-foreground-subtle">
                  {(item.summary?.suggestedForFolder ?? []).join("; ")}
                </p>
              </div>
            ))}
          </div>
        </StoreSection>
      ) : null}

      {/* Catalog section: heading, scope switcher and search live directly above the catalog list. */}
      <section className="space-y-4 border-t border-border/75 pt-6 first:border-t-0 first:pt-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-ui-lg font-medium text-foreground">
            Browse catalog
          </h2>
          <SegmentedControl
            value={segment}
            onValueChange={(value) => onSegmentChange(value as PluginStoreSegment)}
            label={intl.formatMessage({ id: "settings.plugins.store.segment.public" })}
            options={[
              {
                value: "public",
                label: intl.formatMessage({ id: "settings.plugins.store.segment.public" }),
                testId: "plugin-store-segment-public",
              },
              {
                value: "personal",
                label: intl.formatMessage({ id: "settings.plugins.store.segment.personal" }),
                testId: "plugin-store-segment-personal",
              },
            ]}
          />
        </div>
        <SettingsSearchInput
          data-testid="plugin-store-search"
          className="h-8 w-full"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          aria-label={segment === "public" ? "Search public catalog" : "Search personal plugins"}
          placeholder={segment === "public" ? "Search public catalog…" : "Search personal plugins…"}
        />

      {keyword ? (
        <StoreSection
          key="search"
          title={intl.formatMessage(
            { id: "settings.plugins.store.searchResults" },
            { count: String(searchResults.length) },
          )}
        >
          {searchResults.length === 0 ? (
            <p className="border-y border-border/75 py-3 text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "settings.plugins.store.searchEmpty" })}
            </p>
          ) : (
            <CardGrid items={searchResults} actions={actions} locale={locale} />
          )}
        </StoreSection>
      ) : segment === "public" ? (
        <PublicSegment
          actions={actions}
          categoryGroups={categoryGroups}
          expandedGroups={expandedGroups}
          loading={loading}
          locale={locale}
          resolveCategoryLabel={resolveCategoryLabel}
          onToggleGroup={toggleGroup}
        />
      ) : (
        <PersonalSegment
          actions={actions}
          expandedGroups={expandedGroups}
          groups={personalGroups}
          locale={locale}
          onToggleGroup={toggleGroup}
          onBrowseSuggestedSources={onBrowseSuggestedSources}
        />
      )}
      </section>
    </div>
  );
}

export function SegmentPill({
  active,
  label,
  onClick,
  testId,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={active}
      className={cn(
        "inline-flex h-7 items-center rounded-md px-2.5 text-ui-sm font-medium transition-colors",
        active
          ? "bg-selected text-foreground"
          : "font-normal text-foreground-subtle hover:bg-hover hover:text-foreground",
      )}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function StoreSection({
  title,
  children,
  className,
}: {
  title: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={className}>
      <div className="pb-2">
        <h2 className="text-ui-lg font-medium text-foreground">{title}</h2>
      </div>
      <div aria-hidden="true" className="border-t border-border" />
      <div className="mt-2">{children}</div>
    </section>
  );
}

function CardGrid({
  items,
  actions,
  locale,
}: {
  items: StorePluginItem[];
  actions: PluginStoreActions;
  locale: string;
}) {
  return (
    <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
      {items.map((item) => (
        <PluginStoreCard key={item.id} item={item} actions={actions} locale={locale} />
      ))}
    </div>
  );
}

/** Classification/Market grouping: default all starts, manually picked up after display 6 items and the expand entry point. */
function CollapsibleCardGroup({
  groupKey,
  items,
  expanded,
  onToggle,
  actions,
  locale,
}: {
  groupKey: string;
  items: StorePluginItem[];
  expanded: boolean;
  onToggle: (key: string) => void;
  actions: PluginStoreActions;
  locale: string;
}) {
  const { intl } = useOrvletIntl();
  const visible = expanded ? items : items.slice(0, CATEGORY_VISIBLE_LIMIT);
  const hidden = expanded ? [] : items.slice(CATEGORY_VISIBLE_LIMIT);
  const hiddenNames = hidden.slice(0, 2).map((item) => resolveItemDisplayName(item, locale));
  return (
    <div>
      <CardGrid items={visible} actions={actions} locale={locale} />
      {hidden.length > 0 ? (
        <button
          type="button"
          data-testid="plugin-store-group-toggle"
          data-group-key={groupKey}
          className="mt-2 flex w-full min-w-0 items-center gap-2 rounded-xl px-2 py-2 text-left text-ui-base text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground"
          onClick={() => onToggle(groupKey)}
        >
          <span className="flex shrink-0 items-center gap-1.5" aria-hidden="true">
            {hidden.slice(0, 3).map((item) => (
              <PluginStoreAvatar
                key={item.id}
                item={item}
                className="size-5 rounded-md"
                iconClassName="size-2.5"
              />
            ))}
          </span>
          <span className="min-w-0 truncate">
            {hidden.length > hiddenNames.length
              ? intl.formatMessage(
                  { id: "settings.plugins.store.viewMore" },
                  {
                    names: hiddenNames.join(intl.formatMessage({ id: "common.listSeparator" })),
                    count: String(hidden.length - hiddenNames.length),
                  },
                )
              : intl.formatMessage(
                  { id: "settings.plugins.store.viewMoreFew" },
                  {
                    names: hiddenNames.join(intl.formatMessage({ id: "common.listSeparator" })),
                  },
                )}
          </span>
        </button>
      ) : expanded && items.length > CATEGORY_VISIBLE_LIMIT ? (
        <button
          type="button"
          data-testid="plugin-store-group-toggle"
          data-group-key={groupKey}
          className="mt-2 rounded-xl px-2 py-2 text-left text-ui-base text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground"
          onClick={() => onToggle(groupKey)}
        >
          {intl.formatMessage({ id: "settings.plugins.store.showLess" })}
        </button>
      ) : null}
    </div>
  );
}

function PublicSegment({
  actions,
  categoryGroups,
  expandedGroups,
  loading,
  locale,
  resolveCategoryLabel,
  onToggleGroup,
}: {
  actions: PluginStoreActions;
  categoryGroups: ReturnType<typeof groupItemsByCategory>;
  expandedGroups: Record<string, boolean>;
  loading: boolean;
  locale: string;
  resolveCategoryLabel: (category: string) => string;
  onToggleGroup: (key: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const isEmpty = categoryGroups.length === 0;
  if (isEmpty) {
    if (loading) {
      const loadingLabel = intl.formatMessage({ id: "settings.plugins.marketplace.catalogLoading" });
      return (
        <div className="space-y-3 py-1" role="status" aria-label={loadingLabel}>
          <div className="space-y-0.5">
            <p className="text-ui-base font-medium text-foreground">{loadingLabel}</p>
            <p className="text-ui-sm text-foreground-subtle">
              Reading local and configured plugin catalogs. Included extensions below are ready to use now.
            </p>
          </div>
          <div className="grid gap-2.5 sm:grid-cols-2" aria-hidden="true">
            {[0, 1].map((slot) => (
              <div
                key={slot}
                className="flex items-start gap-3 rounded-xl border border-border bg-surface px-3 py-2.5"
              >
                <Skeleton
                  className="mt-0.5 size-9 shrink-0 rounded-lg bg-card-selected"
                  style={{ animationDelay: "0ms" }}
                />
                <div className="min-w-0 flex-1 space-y-2 pt-0.5">
                  <Skeleton
                    className="h-3.5 w-2/5 rounded-md bg-card-selected"
                    style={{ animationDelay: "0ms" }}
                  />
                  <Skeleton
                    className="h-3 w-4/5 rounded-md bg-secondary"
                    style={{ animationDelay: "0ms" }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      );
    }
    return (
      <div className="space-y-1 py-1">
        <p className="text-ui-base text-foreground-subtle">
          {intl.formatMessage({
            id: "settings.plugins.marketplacePlugins.empty",
          })}
        </p>
        <p className="text-ui-sm text-foreground-subtle">
          Check Default marketplaces above to sync sources, or install bundled extensions from Included with Orvlet below.
        </p>
      </div>
    );
  }
  return (
    <div>
      {categoryGroups.map((group) => (
        <StoreSection
          key={group.category}
          className="py-4 first:pt-0 last:pb-0"
          title={
            group.category === FALLBACK_CATEGORY
              ? intl.formatMessage({
                  id: "settings.plugins.store.category.other",
                })
              : resolveCategoryLabel(group.category)
          }
        >
          <CollapsibleCardGroup
            groupKey={`category:${group.category}`}
            items={group.items}
            expanded={expandedGroups[`category:${group.category}`] ?? true}
            onToggle={onToggleGroup}
            actions={actions}
            locale={locale}
          />
        </StoreSection>
      ))}
    </div>
  );
}

function PersonalSegment({
  actions,
  expandedGroups,
  groups,
  locale,
  onToggleGroup,
  onBrowseSuggestedSources,
}: {
  actions: PluginStoreActions;
  expandedGroups: Record<string, boolean>;
  groups: PersonalMarketplaceGroup[];
  locale: string;
  onToggleGroup: (key: string) => void;
  onBrowseSuggestedSources?: () => void;
}) {
  const { intl } = useOrvletIntl();
  if (groups.length === 0) {
    return (
      <div className="flex flex-col items-start gap-3 rounded-xl border border-border bg-surface/40 px-4 py-3">
        <p className="text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.plugins.store.personalEmpty" })}
        </p>
        <p
          className="text-ui-sm text-foreground-subtle"
          data-testid="plugin-store-cross-editor-import-note"
        >
          {intl.formatMessage({ id: "settings.plugins.store.personalEmptyImportNote" })}
        </p>
        {onBrowseSuggestedSources ? (
          <Button
            type="button"
            variant="outline"
            size="lg"
            data-testid="plugin-store-browse-suggested-sources"
            onClick={onBrowseSuggestedSources}
          >
            {intl.formatMessage({ id: "settings.plugins.store.sources.browseSuggested" })}
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div>
      {groups.map((group) => (
        <StoreSection
          key={group.marketplace}
          title={group.title}
          className="py-4 first:pt-0 last:pb-0"
        >
          <CollapsibleCardGroup
            groupKey={`marketplace:${group.marketplace}`}
            items={group.items}
            expanded={expandedGroups[`marketplace:${group.marketplace}`] ?? true}
            onToggle={onToggleGroup}
            actions={actions}
            locale={locale}
          />
        </StoreSection>
      ))}
    </div>
  );
}
