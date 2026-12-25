import { usePluginContentReview } from "./usePluginContentReview.js";
/* eslint-disable max-lines -- The plugin store container unifies the order list/details, marketplace source dialog, removal confirmation, experimental jumps and skill upgrades; centralized maintenance ensures interaction consistency. */
import { PluginAddMenu } from "@/settings/PluginAddMenu.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Settings } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { usePluginStoreOrder } from "@/hooks/usePluginStoreOrder.js";
import { useOrvletSessionService } from "@/hooks/useOrvletSessionService.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { invalidateDeferredDraftSessionForSkillChange } from "@/lib/orvletDraftSkillInvalidation.js";
import { refreshSharedSkillStoreForWorkspace } from "@/lib/skillStoreRefresh.js";
import {
  PluginDetailRow,
  PluginHookDetails,
  PluginWarningList,
} from "@/settings/InstalledPluginManagement.js";
import { AddMarketplaceSourceDialog } from "@/settings/AddMarketplaceSourceDialog.js";
import { BundledStarterCatalogSection } from "@/settings/BundledStarterCatalogSection.js";
import { CrossEditorImportPanel } from "@/settings/CrossEditorImportPanel.js";
import { InstalledEditorAddons } from "@/settings/InstalledEditorAddons.js";
import { PluginStoreListView, type PluginStoreSegment } from "@/settings/PluginStoreListView.js";
import { PluginRecommendations } from "@/settings/PluginRecommendations.js";
import { isPluginRecommendationInventoryCurrent } from "@/settings/pluginRecommendationRanking.js";
import {
  PluginStoreAdvancedSection,
  PluginStoreDetailView,
} from "@/settings/PluginStoreDetailView.js";
import { DefaultMarketplaceStatusPanel } from "@/settings/DefaultMarketplaceStatusPanel.js";
import { defaultCatalogsToFetch } from "@/settings/defaultMarketplaceStatus.js";
import { PluginStoreSourcesDialog } from "@/settings/PluginStoreSourcesDialog.js";
import type { PluginStoreActions } from "@/settings/PluginStoreCard.js";
import {
  buildStoreItems,
  canUpdatePluginItem,
  isPluginUpdatePending,
  resolveItemDisplayName,
  resolvePluginDisplayName,
  type StorePluginItem,
} from "@/settings/pluginStoreListing.js";
import { PluginUninstallConfirmDialog } from "@/settings/PluginUninstallConfirmDialog.js";
import { usePluginUninstall } from "@/settings/usePluginUninstall.js";
import { consumePluginStoreOpenTarget } from "@/lib/pluginStoreNavigation.js";
import { SettingsBreadcrumbReporter } from "@/settings/SettingsHeaderBreadcrumb.js";
import {
  buildPluginStoreTryMention,
  buildPluginStoreTryPrompt,
} from "@/settings/pluginStoreTryPrompt.js";

interface PluginStorePageProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  onCreateTask?: (request?: CreateTaskRequest) => void;
  onManageInstalled: () => void;
}

type PluginStoreView = "store" | "detail";

export function PluginStorePage({
  workspacePath,
  workspaceIdentity,
  onCreateTask,
  onManageInstalled,
}: PluginStorePageProps) {
  const { intl, locale } = useOrvletIntl();
  const contentReview = usePluginContentReview(workspaceIdentity?.trim() || workspacePath || "");
  const { order: storeOrder, refresh: refreshStoreOrder } = usePluginStoreOrder();
  const { pluginManagementService, skillsService } = useServices();
  const orvletSessionService = useOrvletSessionService(
    workspacePath ?? undefined,
    undefined,
    workspaceIdentity,
  );
  const plugins = usePluginManagementStore((state) => state.plugins);
  const pluginDiagnostics = usePluginManagementStore((state) => state.diagnostics);
  const marketplaces = usePluginManagementStore((state) => state.marketplaces);
  const marketplaceAvailabilityKnown = usePluginManagementStore(
    (state) => state.marketplaceAvailabilityKnown,
  );
  const availablePlugins = usePluginManagementStore((state) => state.availablePlugins);
  const installedPlugins = usePluginManagementStore((state) => state.installedPlugins);
  const restorableBuiltins = usePluginManagementStore((state) => state.restorableBuiltins);
  const loading = usePluginManagementStore((state) => state.loading);
  const loadedWorkspacePath = usePluginManagementStore((state) => state.workspacePath);
  const loadedWorkspaceIdentity = usePluginManagementStore((state) => state.workspaceIdentity);
  const configScope = usePluginManagementStore((state) => state.configScope);
  const error = usePluginManagementStore((state) => state.error);
  const operationId = usePluginManagementStore((state) => state.operationId);
  const describeCache = usePluginManagementStore((state) => state.describeCache);
  const initialize = usePluginManagementStore((state) => state.initialize);
  const updateMarketplace = usePluginManagementStore((state) => state.updateMarketplace);
  const addMarketplace = usePluginManagementStore((state) => state.addMarketplace);
  const removeMarketplace = usePluginManagementStore((state) => state.removeMarketplace);
  const validateSource = usePluginManagementStore((state) => state.validateSource);
  const restoreDefaultMarketplaces = usePluginManagementStore(
    (state) => state.restoreDefaultMarketplaces,
  );
  const { settings } = useSettings();
  const workOffline = settings?.offlineMode === true;
  const [restoreDefaultsMessage, setRestoreDefaultsMessage] = useState<string | null>(null);
  // Default catalogs this visit already tried: a failed fetch is not retried until the page is opened again
  // or Refresh is pressed (specs/plugin-sources.md, "Default marketplaces").
  const attemptedDefaultFetchesRef = useRef(new Set<string>());
  // Set while Restore default marketplaces runs: restoring registers sources and must not fetch them.
  const restoringDefaultsRef = useRef(false);
  const installPlugin = usePluginManagementStore((state) => state.installPlugin);
  const describePlugin = usePluginManagementStore((state) => state.describePlugin);
  const updatePlugin = usePluginManagementStore((state) => state.updatePlugin);
  const restoreBuiltin = usePluginManagementStore((state) => state.restoreBuiltin);

  const [view, setView] = useState<PluginStoreView>("store");
  const [detailPluginId, setDetailPluginId] = useState<string | null>(null);
  const [segment, setSegment] = useState<PluginStoreSegment>("public");
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [addMarketplaceError, setAddMarketplaceError] = useState<string | null>(null);
  const [suggestedAddError, setSuggestedAddError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // On returning to the list page, restore the scroll position from before the details (the main container of the Settings page is the scroller).
  const storeScrollTopRef = useRef(0);
  const [initialNavigationTarget] = useState(() => consumePluginStoreOpenTarget());
  const initialNavigationTargetRef = useRef(initialNavigationTarget);
  useEffect(() => {
    if (initialNavigationTarget?.intent === "add-marketplace") setAddSourceOpen(true);
  }, [initialNavigationTarget]);

  const normalizedWorkspaceIdentity = workspaceIdentity?.trim() || null;
  const recommendationInventoryReady = isPluginRecommendationInventoryCurrent({
    workspacePath,
    workspaceIdentity,
    loadedWorkspacePath,
    loadedWorkspaceIdentity,
    configScope,
    marketplaceAvailabilityKnown,
    loading,
    operationId,
  });

  useEffect(() => {
    if (!workspacePath) {
      return;
    }
    // The marketplace only manages the Host user inventory; even when opened from a Workspace in the current window, do not
    // Bring Workspace config projects into the marketplace; otherwise the project configuration would look like an installed scope.
    void initialize({
      workspacePath,
      workspaceIdentity,
      configScope: "user",
      pluginService: pluginManagementService,
    });
  }, [initialize, pluginManagementService, workspaceIdentity, workspacePath]);

  // Opening the marketplace loads the catalogs of the default sources that are not loaded yet, one at a
  // time and visibly. Nothing is fetched while Work offline is on or before that setting is known.
  useEffect(() => {
    if (!settings || workOffline || loading || operationId !== null) return;
    if (restoringDefaultsRef.current) return;
    if (!workspacePath || !marketplaceAvailabilityKnown) return;
    if (
      loadedWorkspacePath !== workspacePath ||
      loadedWorkspaceIdentity !== normalizedWorkspaceIdentity
    ) {
      return;
    }
    const [next] = defaultCatalogsToFetch({
      marketplaces,
      attempted: attemptedDefaultFetchesRef.current,
      offline: false,
    });
    if (!next) return;
    attemptedDefaultFetchesRef.current.add(next);
    void updateMarketplace(next, pluginManagementService).then(() => {
      // The failure is shown on the source's own status line, so it does not also take over the page error.
      const state = usePluginManagementStore.getState();
      if (state.marketplaces.find((item) => item.id === next)?.refreshFailure) {
        usePluginManagementStore.setState({ error: null });
      }
    });
  }, [
    loadedWorkspaceIdentity,
    loadedWorkspacePath,
    loading,
    marketplaceAvailabilityKnown,
    marketplaces,
    normalizedWorkspaceIdentity,
    operationId,
    pluginManagementService,
    settings,
    updateMarketplace,
    workOffline,
    workspacePath,
  ]);

  const handleRestoreDefaultMarketplaces = useCallback(async () => {
    setRestoreDefaultsMessage(null);
    restoringDefaultsRef.current = true;
    let restored: number | null;
    try {
      restored = await restoreDefaultMarketplaces(pluginManagementService);
    } finally {
      // Restoring registers sources and makes no request: the restored catalogs wait for the next opening
      // of the marketplace or Refresh.
      for (const marketplace of usePluginManagementStore.getState().marketplaces) {
        if (marketplace.isDefault) attemptedDefaultFetchesRef.current.add(marketplace.id);
      }
      restoringDefaultsRef.current = false;
    }
    if (restored === null) return;
    setRestoreDefaultsMessage(
      restored === 0
        ? intl.formatMessage({ id: "settings.plugins.defaultMarketplaces.restoredNone" })
        : intl.formatMessage(
            {
              id:
                restored === 1
                  ? "settings.plugins.defaultMarketplaces.restoredOne"
                  : "settings.plugins.defaultMarketplaces.restoredCount",
            },
            { count: restored },
          ),
    );
  }, [intl, pluginManagementService, restoreDefaultMarketplaces]);

  const items = useMemo(
    () =>
      buildStoreItems({
        marketplaces,
        marketplaceAvailabilityKnown,
        availablePlugins,
        installedPlugins,
        plugins,
        restorableBuiltins,
      }),
    [
      availablePlugins,
      installedPlugins,
      marketplaceAvailabilityKnown,
      marketplaces,
      plugins,
      restorableBuiltins,
    ],
  );
  const itemById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const detailItem = detailPluginId ? (itemById.get(detailPluginId) ?? null) : null;
  // Additional warnings and diagnostics (such as an empty skill path scan declaration) are shown in the detailed advanced area, avoiding silent failure.
  const detailPluginInfo = detailItem?.info;
  const detailPluginWarnings = detailPluginInfo
    ? pluginDiagnostics.filter(
        (diagnostic) =>
          diagnostic.pluginId === detailPluginInfo.id && diagnostic.severity === "warning",
      )
    : [];

  // Detail page data supplementation: for items without time information (not-installed candidates), describe as required and take the returned fields from the component list + manifest.
  useEffect(() => {
    if (view !== "detail" || !detailItem || detailItem.info) return;
    void describePlugin(
      detailItem.id,
      detailItem.name,
      detailItem.marketplace,
      pluginManagementService,
    );
  }, [describePlugin, detailItem, pluginManagementService, view]);

  // When the detail item disappears (e.g., a record that is removed and can be restored after reinsertion), return to the list to avoid empty details.
  useEffect(() => {
    if (view === "detail" && detailPluginId && !itemById.has(detailPluginId)) {
      setView("store");
      setDetailPluginId(null);
    }
  }, [detailPluginId, itemById, view]);

  const scrollContainer = (): HTMLElement | null => rootRef.current?.closest("main") ?? null;

  const openDetail = useCallback((pluginId: string) => {
    storeScrollTopRef.current =
      (rootRef.current?.closest("main") as HTMLElement | null)?.scrollTop ?? 0;
    setDetailPluginId(pluginId);
    setView("detail");
    requestAnimationFrame(() => {
      const main = rootRef.current?.closest("main");
      if (main) main.scrollTop = 0;
    });
  }, []);

  useEffect(() => {
    const target = initialNavigationTargetRef.current;
    if (
      !target?.pluginId ||
      loading ||
      loadedWorkspacePath !== workspacePath ||
      loadedWorkspaceIdentity !== normalizedWorkspaceIdentity
    ) {
      return;
    }
    initialNavigationTargetRef.current = null;
    if (itemById.has(target.pluginId)) {
      openDetail(target.pluginId);
      return;
    }
    // Updated candidates still lack a stable ID; Search should show the user a clear empty result instead of incorrect details.
    setView("store");
    setQuery(target.pluginId);
  }, [
    itemById,
    loadedWorkspaceIdentity,
    loadedWorkspacePath,
    loading,
    normalizedWorkspaceIdentity,
    openDetail,
    workspacePath,
  ]);

  const backToStore = useCallback(() => {
    setView("store");
    setDetailPluginId(null);
    requestAnimationFrame(() => {
      const main = scrollContainer();
      if (main) main.scrollTop = storeScrollTopRef.current;
    });
  }, []);

  // The top-level update is the real network update: updateMarketplace(null) refreshes the entire marketplace manifest (including CDN and git sources).
  // After the operation completes, the overview is reloaded, and then the number of logs to be updated is finalized.
  // Users cannot see new plugins from the update CDN (the "Update" → update(null) spec does not apply).
  const handleRefresh = async () => {
    void refreshStoreOrder(true);
    setRefreshing(true);
    try {
      await handleCheckForUpdates();
    } finally {
      setRefreshing(false);
    }
  };

  // Additional package changes on install/unmount/... consistently close the failed draft session and refresh skills,
  // Avoid remaining suspicion or old version capacity in the session.
  const refreshAfterPluginChange = useCallback(async () => {
    await invalidateDeferredDraftSessionForSkillChange({
      orvletSessionService,
      workspacePath,
      workspaceIdentity: normalizedWorkspaceIdentity ?? undefined,
      reason: "settings-plugin-enabled",
    });
    await refreshSharedSkillStoreForWorkspace({
      workspacePath,
      workspaceIdentity: normalizedWorkspaceIdentity,
      skillsService,
    });
  }, [normalizedWorkspaceIdentity, skillsService, workspacePath, orvletSessionService]);

  const uninstall = usePluginUninstall({
    pluginService: pluginManagementService,
    installedPlugins,
    plugins,
    operationId,
    onAfterUninstall: async () => {
      await refreshAfterPluginChange();
    },
  });

  const handleInstall = useCallback(
    async (item: StorePluginItem) => {
      if (item.restorable) {
        await restoreBuiltin(item.id, pluginManagementService, contentReview.review);
      } else {
        await installPlugin(item.name, item.marketplace, pluginManagementService, "user", contentReview.review);
      }
      // Installed/Recovery will introduce new skills and commands, with opening/Remove the same way to finish updating.
      await refreshAfterPluginChange();
    },
    [contentReview.review, installPlugin, pluginManagementService, refreshAfterPluginChange, restoreBuiltin],
  );

  const handleUpdatePlugin = useCallback(
    async (pluginId: string) => {
      await updatePlugin(pluginId, pluginManagementService, contentReview.review);
      if (usePluginManagementStore.getState().error) {
        return;
      }
      // Plugin updates replace skills, commands, and MCP definitions.
      // Refresh session state to ensure new sessions use the updated definitions.
      await refreshAfterPluginChange();
    },
    [contentReview.review, pluginManagementService, refreshAfterPluginChange, updatePlugin],
  );

  const handleCheckForUpdates = useCallback(async () => {
    const succeeded = await updateMarketplace(null, pluginManagementService);
    if (!succeeded) {
      const message = usePluginManagementStore.getState().error;
      if (message) {
        toast(message);
      }
      return;
    }
    const pendingCount = usePluginManagementStore
      .getState()
      .installedPlugins.filter((item) => isPluginUpdatePending(item.updateStatus)).length;
    if (pendingCount > 0) {
      toast(
        intl.formatMessage(
          { id: "settings.plugins.checkForUpdates.found" },
          { count: String(pendingCount) },
        ),
      );
      return;
    }
    toast(intl.formatMessage({ id: "settings.plugins.checkForUpdates.none" }));
  }, [intl, pluginManagementService, updateMarketplace]);

  const handleAddMarketplace = useCallback(
    async (source: string) => {
      const succeeded = await addMarketplace(source, pluginManagementService);
      setAddMarketplaceError(
        succeeded ? null : (usePluginManagementStore.getState().error ?? null),
      );
      // Switch to "personal" segment on success so the user immediately sees their newly added marketplace source.
      if (succeeded) setSegment("personal");
      return succeeded;
    },
    [addMarketplace, pluginManagementService],
  );

  // Suggested sources (specs/plugin-sources.md) use the same add-source operation; the dialog stays
  // open so the row can switch to "Added" or show the error next to the list.
  const handleAddSuggestedMarketplace = useCallback(
    async (source: string) => {
      setSuggestedAddError(null);
      const succeeded = await addMarketplace(source, pluginManagementService);
      setSuggestedAddError(succeeded ? null : (usePluginManagementStore.getState().error ?? null));
      if (succeeded) setSegment("personal");
    },
    [addMarketplace, pluginManagementService],
  );

  const handleUsePrompt = useCallback(
    (item: StorePluginItem, prompt: string) => {
      // Prompts from uninstalled plugins guide the user to install first.
      if (!item.installed) {
        void handleInstall(item);
        return;
      }
      if (!workspacePath || !onCreateTask) {
        return;
      }
      // The original entrance Root the standard new-task orchestration, writing only session store,
      // Settings The mask will not leave composer remount It may also be covered in advance. now unified commission Root,
      // Repeated at the same time @ Picker of canonical Plugin Link, not adding the second set of reference.
      onCreateTask({
        initialPrompt: buildPluginStoreTryPrompt({ item, locale, prompt }),
        initialPromptMention: buildPluginStoreTryMention({ item, locale }),
      });
    },
    [handleInstall, locale, onCreateTask, workspacePath],
  );

  const actions: PluginStoreActions = useMemo(
    () => ({
      onOpenDetail: openDetail,
      onInstall: (item) => void handleInstall(item),
      onUninstall: uninstall.requestUninstall,
      onUpdate: (pluginId) => void handleUpdatePlugin(pluginId),
      operationId,
      togglingPluginId: null,
    }),
    [handleInstall, handleUpdatePlugin, openDetail, operationId, uninstall.requestUninstall],
  );

  if (!workspacePath) {
    return (
      <div className="rounded-lg border border-border bg-card px-3 py-2 text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "settings.plugins.noWorkspace" })}
      </div>
    );
  }

  const detailUpdatePending = canUpdatePluginItem(detailItem);

  return (
    <div ref={rootRef} className="space-y-5" data-testid="plugin-store-root" data-view={view}>
      <SettingsBreadcrumbReporter
        items={
          view === "detail" && detailItem
            ? [{ label: resolveItemDisplayName(detailItem, locale) }]
            : []
        }
        onSectionSelect={backToStore}
      />
      {view === "store" ? (
        <div className="space-y-1.5 border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p
              data-testid="plugin-store-title"
              className="max-w-[70ch] text-ui-base text-foreground-subtle"
            >
              Browse local, bundled, and registered add-ons for skills, commands, and MCP servers.
            </p>
            {/* Updates: Updates / Market Source Management (Wheel)/ New market sources. */}
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                data-testid="plugin-store-refresh"
                variant="ghost"
                size="sm"
                aria-label={
                  refreshing
                    ? intl.formatMessage({ id: "settings.plugins.refreshing" })
                    : intl.formatMessage({ id: "settings.plugins.refresh" })
                }
                onClick={() => void handleRefresh()}
                disabled={refreshing}
              >
                <RefreshCw
                  className={refreshing ? "size-3.5 animate-spin" : "size-3.5"}
                  aria-hidden="true"
                />
                <span>
                  {refreshing
                    ? intl.formatMessage({ id: "settings.plugins.refreshing" })
                    : intl.formatMessage({ id: "settings.plugins.refresh" })}
                </span>
              </Button>
              <Button
                type="button"
                data-testid="plugin-store-sources-open"
                variant="ghost"
                size="sm"
                aria-label={intl.formatMessage({ id: "settings.plugins.store.sources.title" })}
                onClick={() => setSourcesOpen(true)}
              >
                <Settings className="size-3.5" aria-hidden="true" />
                <span>{intl.formatMessage({ id: "settings.plugins.store.sources.title" })}</span>
              </Button>
              <PluginAddMenu
                testId="plugin-store-create"
                onCreateTask={onCreateTask}
                onAddMarketplace={() => {
                  setAddMarketplaceError(null);
                  setAddSourceOpen(true);
                }}
              />
            </div>
          </div>
        </div>
      ) : null}

      {error && !addSourceOpen ? (
        <div
          className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-base text-destructive"
          data-testid="plugin-store-error"
        >
          {error}
        </div>
      ) : null}

      {view === "store" ? (
        <div className="space-y-2.5">
          <DefaultMarketplaceStatusPanel
            marketplaces={marketplaces}
            operationId={operationId}
            offline={workOffline}
          />
          <PluginRecommendations
            key={`${workspacePath ?? ""}\u0000${normalizedWorkspaceIdentity ?? ""}`}
            ready={recommendationInventoryReady}
            marketplaces={marketplaces}
            availablePlugins={availablePlugins}
            installedPluginIds={installedPlugins.map((plugin) => plugin.id)}
            onReview={(pluginId) => {
              if (recommendationInventoryReady && itemById.has(pluginId)) openDetail(pluginId);
            }}
          />
        </div>
      ) : null}

      {view === "detail" && detailItem ? (
        <PluginStoreDetailView
          item={detailItem}
          actions={actions}
          describeEntry={describeCache[detailItem.id]}
          onRetryDescribe={() =>
            void describePlugin(
              detailItem.id,
              detailItem.name,
              detailItem.marketplace,
              pluginManagementService,
              true,
            )
          }
          onUsePrompt={handleUsePrompt}
          advanced={
            detailItem.info ? (
              <div className="space-y-4">
                {detailUpdatePending ? (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2">
                    <div className="min-w-0">
                      <p className="text-ui-base font-medium text-foreground">
                        {detailItem.installedMeta?.updateStatus === "update-available"
                          ? intl.formatMessage(
                              { id: "settings.plugins.detail.updateAvailable" },
                              { version: detailItem.installedMeta?.latestVersion ?? "" },
                            )
                          : intl.formatMessage({ id: "settings.plugins.detail.versionChanged" })}
                      </p>
                      <p className="text-ui-sm text-foreground-subtle">
                        {intl.formatMessage({
                          id: "settings.plugins.detail.updateNewSessionsNote",
                        })}
                      </p>
                    </div>
                    <Button
                      type="button"
                      data-testid="plugin-store-detail-update"
                      variant="outline"
                      size="sm"
                      disabled={operationId === `plugin:update:${detailItem.id}`}
                      onClick={() => void handleUpdatePlugin(detailItem.id)}
                    >
                      {intl.formatMessage({ id: "settings.plugins.detail.update" })}
                    </Button>
                  </div>
                ) : null}
                <PluginStoreAdvancedSection>
                  {detailPluginWarnings.length > 0 ? (
                    <div>
                      <div className="mb-2 text-ui-sm font-medium text-foreground">
                        {intl.formatMessage({ id: "settings.plugins.detail.warnings" })}
                      </div>
                      <PluginWarningList warnings={detailPluginWarnings} />
                    </div>
                  ) : null}
                  <PluginDetailRow
                    label={intl.formatMessage({ id: "settings.plugins.detail.rootPath" })}
                    value={detailItem.info.rootPath}
                  />
                  {(detailItem.info.hookDetails ?? []).length > 0 ? (
                    <PluginHookDetails hooks={detailItem.info.hookDetails ?? []} />
                  ) : null}
                </PluginStoreAdvancedSection>
              </div>
            ) : undefined
          }
        />
      ) : (
        <PluginStoreListView
          order={storeOrder}
          items={items}
          marketplaces={marketplaces}
          actions={actions}
          loading={loading || (operationId?.startsWith("marketplace:update:") ?? false)}
          query={query}
          onQueryChange={setQuery}
          segment={segment}
          onSegmentChange={setSegment}
          onOpenManage={onManageInstalled}
          onBrowseSuggestedSources={() => {
            setSuggestedAddError(null);
            setSourcesOpen(true);
          }}
        />
      )}

      {view === "store" ? (
        <>
          {/* Default-populated, offline (specs/cross-editor-compatibility.md): bundled themes/clips
              plus static suggested sources; rendering fetches nothing. */}
          <BundledStarterCatalogSection
            marketplaces={marketplaces}
            operationId={operationId}
            onAddSuggestedSource={(source) => void handleAddSuggestedMarketplace(source)}
          />
          {suggestedAddError ? (
            <div
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm text-destructive"
              data-testid="bundled-starter-catalog-add-error"
              role="alert"
            >
              {suggestedAddError}
            </div>
          ) : null}
          <CrossEditorImportPanel />
          <InstalledEditorAddons />
        </>
      ) : null}

      <PluginUninstallConfirmDialog
        open={uninstall.pendingPlugin !== null}
        pluginName={
          uninstall.pendingPlugin
            ? resolvePluginDisplayName(
                itemById.get(uninstall.pendingPlugin.id) ?? {
                  name: uninstall.pendingPlugin.name,
                },
                locale,
              )
            : ""
        }
        pending={uninstall.uninstalling}
        onCancel={uninstall.cancelUninstall}
        onConfirm={() => void uninstall.confirmUninstall()}
      />
      {contentReview.dialog}
      <PluginStoreSourcesDialog
        open={sourcesOpen}
        onOpenChange={setSourcesOpen}
        marketplaces={marketplaces}
        onAddMarketplace={() => {
          setSourcesOpen(false);
          setAddMarketplaceError(null);
          setAddSourceOpen(true);
        }}
        onUpdateMarketplace={(marketplace) =>
          void updateMarketplace(marketplace, pluginManagementService)
        }
        onRemoveMarketplace={(marketplace) =>
          void removeMarketplace(marketplace, pluginManagementService)
        }
        onAddSuggestedMarketplace={(source) => void handleAddSuggestedMarketplace(source)}
        addSuggestedError={suggestedAddError}
        operationId={operationId}
        offline={workOffline}
        onRestoreDefaultMarketplaces={() => void handleRestoreDefaultMarketplaces()}
        restoreDefaultsMessage={restoreDefaultsMessage}
        onValidateMarketplace={(source) => void validateSource(source, pluginManagementService)}
        diagnostics={pluginDiagnostics}
      />
      <AddMarketplaceSourceDialog
        open={addSourceOpen}
        onOpenChange={setAddSourceOpen}
        onAddMarketplace={handleAddMarketplace}
        operationId={operationId}
        error={addMarketplaceError}
      />
    </div>
  );
}
