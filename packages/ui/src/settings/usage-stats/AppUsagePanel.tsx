import { RefreshCcw } from "lucide-react";
import { Fragment, lazy, useMemo, useState } from "react";
import { APP_USAGE_RANGES } from "@orvlet/shared";
import type { AppUsageRange, AppUsageSnapshot } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useAppUsageStats } from "@/hooks/useUsageStats.js";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { applyUsageModelView, EMPTY_USAGE_MODEL_VIEW, type UsageCatalogModel } from "@orvlet/shared/usage-model-view";
import { pruneAppUsageSnapshotByRetention, type UsageRetentionDays } from "@orvlet/shared/usage-pace";
import { AppUsageOtherAgentsSection } from "@/settings/usage-stats/AppUsageOtherAgentsSection.js";
import { UsageModelViewControls } from "@/settings/usage-stats/UsageModelViewControls.js";
import { UsageChartLoadBoundary } from "@/settings/usage-stats/UsageChartLoadBoundary.js";
import { UsageHeatmap } from "@/settings/usage-stats/UsageHeatmap.js";
import { UsageStatsErrorNotice } from "@/settings/usage-stats/UsageStatsErrorNotice.js";
import { AppUsageAttributionSection } from "@/settings/usage-stats/AppUsageAttributionSection.js";
import { AppUsageCostSection } from "@/settings/usage-stats/AppUsageCostSection.js";
import { AppUsageActivitySection } from "@/settings/usage-stats/AppUsageActivitySection.js";
import { UsagePaceAndRetentionBar } from "@/settings/usage-stats/UsagePaceAndRetentionBar.js";
import { isUsageNoActiveWorkspaceError } from "@/lib/usageErrorCopy.js";
import { formatAppUsageDuration } from "@/lib/appUsageDuration.js";
import {
  USAGE_STATS_TABS_LIST_CLASS,
  USAGE_STATS_TABS_TRIGGER_CLASS,
  UsageEmptyState,
  formatSummaryCompactTokenUsage,
} from "@/settings/usage-stats/usageStatsUiParts.js";

// Recharts triggers the decimal.js-light LN10 check during module initialization,
// On Electron Linux, the container blocks the whole renderer after the chart is lazily loaded,
// Normal startup and e2e never open the Usage page first, so they are unaffected by the chart's dependencies; Usage is also isolated behind local boundaries.
const AppUsageDailyModelTrendChart = lazy(() =>
  import("@/settings/usage-stats/AppUsageDailyModelTrendChart.js").then((module) => ({
    default: module.AppUsageDailyModelTrendChart,
  })),
);
const AppUsageModelUsagePieChart = lazy(() =>
  import("@/settings/usage-stats/AppUsageModelUsagePieChart.js").then((module) => ({
    default: module.AppUsageModelUsagePieChart,
  })),
);

export function AppUsagePanel({
  workspacePath,
  workspaceIdentity,
  onSetPrice,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  /** Opens the model provider settings, where a model's price is entered (row 3118). */
  onSetPrice?: () => void;
} = {}) {
  const { intl, locale } = useOrvletIntl();
  const [range, setRange] = useState<AppUsageRange>("7d");
  const { snapshot: rawLifetimeSnapshot, refresh: refreshLifetime } = useAppUsageStats("all");
  const { snapshot: unprunedRawSnapshot, loading, error, refresh } = useAppUsageStats(range);
  const { settings, update } = useSettings();
  const retentionDays = settings?.usageRetentionDays;
  const lifetimeSnapshot = useMemo(
    () =>
      rawLifetimeSnapshot
        ? pruneAppUsageSnapshotByRetention(rawLifetimeSnapshot, retentionDays)
        : null,
    [rawLifetimeSnapshot, retentionDays],
  );
  const rawSnapshot = useMemo(
    () =>
      unprunedRawSnapshot
        ? pruneAppUsageSnapshotByRetention(unprunedRawSnapshot, retentionDays)
        : null,
    [unprunedRawSnapshot, retentionDays],
  );
  const handleRetentionChange = (next: UsageRetentionDays) => {
    void update({ usageRetentionDays: next }).then(() => {
      void Promise.all([refresh(), refreshLifetime()]);
    });
  };
  const modelSelection = useModelSelectionView(workspacePath, null, workspaceIdentity);
  const view = settings?.usageModelView ?? EMPTY_USAGE_MODEL_VIEW;
  const catalog = useMemo<UsageCatalogModel[]>(
    () =>
      modelSelection.state.status === "ready"
        ? modelSelection.state.view.providers.flatMap((provider) =>
            provider.models.map((model) => ({
              providerId: String(provider.providerId),
              modelId: String(model.modelId),
              price: (model.config as { properties?: { price?: UsageCatalogModel["price"] } | null }).properties?.price ?? null,
            })),
          )
        : [],
    [modelSelection.state],
  );
  const viewResult = useMemo(() => (rawSnapshot ? applyUsageModelView(rawSnapshot, view, catalog) : null), [rawSnapshot, view, catalog]);
  const snapshot = viewResult?.snapshot ?? null;

  if (!snapshot && isUsageNoActiveWorkspaceError(error)) {
    // Usage is read through an open project's agent host; without one there is nothing to show yet.
    return (
      <UsageEmptyState
        title={intl.formatMessage({ id: "settings.usage.noWorkspaceTitle" })}
        description={intl.formatMessage({ id: "settings.usage.noWorkspaceDescription" })}
      />
    );
  }

  if (loading && !snapshot) {
    return (
      <div className="space-y-5">
        <AppUsageLifetimeSummaryStrip snapshot={lifetimeSnapshot} />
      <UsagePaceAndRetentionBar
        retention={settings?.usageRetentionDays}
        onRetentionChange={handleRetentionChange}
      />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.usage.appUsageRangeTitle" })}
          </div>
          <AppUsageRangeTabs range={range} onRangeChange={setRange} />
        </div>
        {/* App Usage only uses locally collected session history and cannot reuse data loaded from the Coding Plan monitor API.*/}
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.loadingTitle" })}
          description={intl.formatMessage({
            id: "settings.usage.appUsageLoadingDescription",
          })}
        />
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="space-y-5">
        <AppUsageLifetimeSummaryStrip snapshot={lifetimeSnapshot} />
      <UsagePaceAndRetentionBar
        retention={settings?.usageRetentionDays}
        onRetentionChange={handleRetentionChange}
      />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.usage.appUsageRangeTitle" })}
          </div>
          <AppUsageRangeTabs range={range} onRangeChange={setRange} />
        </div>
        {error ? <UsageStatsErrorNotice /> : null}
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
          description={intl.formatMessage({
            id: "settings.usage.emptyDescription",
          })}
        />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <AppUsageLifetimeSummaryStrip snapshot={lifetimeSnapshot} />
      <UsagePaceAndRetentionBar
        retention={settings?.usageRetentionDays}
        onRetentionChange={handleRetentionChange}
      />
      {lifetimeSnapshot?.heatmap.weeks.length ? (
        <UsageHeatmap locale={locale} intl={intl} weeks={lifetimeSnapshot.heatmap.weeks} />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "settings.usage.appUsageRangeTitle" })}
        </div>
        <AppUsageRangeTabs range={range} onRangeChange={setRange} />
      </div>
      {error ? <UsageStatsErrorNotice /> : null}

      <UsageChartLoadBoundary
        scope="settings.usage.app-daily-model-chart"
        resetKeys={[snapshot.range, snapshot.generatedAt]}
        loadingDescription={intl.formatMessage({
          id: "settings.usage.appUsageLoadingDescription",
        })}
      >
        <AppUsageDailyModelTrendChart snapshot={snapshot} />
      </UsageChartLoadBoundary>
      <UsageChartLoadBoundary
        scope="settings.usage.app-model-pie-chart"
        resetKeys={[snapshot.range, snapshot.generatedAt, "model-pie"]}
        loadingDescription={intl.formatMessage({
          id: "settings.usage.appUsageLoadingDescription",
        })}
      >
        <AppUsageModelUsagePieChart snapshot={snapshot} />
      </UsageChartLoadBoundary>
      {rawSnapshot && viewResult ? (
        <UsageModelViewControls
          view={view}
          result={viewResult}
          rawSnapshot={rawSnapshot}
          catalog={catalog}
          onSetPrice={onSetPrice}
          onChange={(next) => void update({ usageModelView: next })}
        />
      ) : null}
      <AppUsageCostSection snapshot={snapshot} />
      <AppUsageOtherAgentsSection range={range} catalog={catalog} />
      <AppUsageAttributionSection snapshot={snapshot} />
      <AppUsageActivitySection snapshot={snapshot} />

      <div className="flex justify-end">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 rounded-md bg-background"
          onClick={() => {
            void Promise.all([refresh(), refreshLifetime()]);
          }}
        >
          <RefreshCcw className="size-3.5" />
          {intl.formatMessage({ id: "settings.usage.refresh" })}
        </Button>
      </div>
    </div>
  );
}

function AppUsageLifetimeSummaryStrip({ snapshot }: { snapshot: AppUsageSnapshot | null }) {
  const { intl, locale } = useOrvletIntl();
  const items = [
    {
      label: intl.formatMessage({ id: "settings.usage.lifetimeTotalTokens" }),
      value: snapshot ? formatSummaryCompactTokenUsage(locale, snapshot.summary.totalTokens) : "--",
    },
    {
      // The value is the busiest single day's token count, not a total.
      label: intl.formatMessage({ id: "settings.usage.lifetimePeakDay" }),
      description: intl.formatMessage({ id: "settings.usage.lifetimePeakDayDescription" }),
      value: snapshot
        ? formatSummaryCompactTokenUsage(locale, snapshot.summary.peakDayTokens)
        : "--",
    },
    {
      label: intl.formatMessage({ id: "settings.usage.longestSession" }),
      value: snapshot ? formatAppUsageDuration(snapshot.summary.longestSessionMs, (descriptor) =>
            intl.formatMessage(descriptor),
          ) : "--",
    },
  ];

  return (
    <section className="flex flex-col overflow-hidden rounded-xl bg-surface sm:flex-row sm:items-center">
      {items.map((item, index) => (
        <Fragment key={item.label}>
          {index > 0 ? (
            <div aria-hidden="true" className="hidden h-7 w-px bg-border sm:block" />
          ) : null}
          <div
            className="min-w-0 flex-1 px-4 py-3 text-center"
            title={item.description}
          >
            <div className="truncate text-ui-lg font-medium text-foreground">{item.value}</div>
            <div className="mt-1 truncate text-ui-base text-foreground-subtle">{item.label}</div>
          </div>
        </Fragment>
      ))}
    </section>
  );
}

function AppUsageRangeTabs({
  range,
  onRangeChange,
}: {
  range: AppUsageRange;
  onRangeChange: (range: AppUsageRange) => void;
}) {
  const { intl } = useOrvletIntl();
  return (
    <Tabs
      value={range}
      onValueChange={(value) => onRangeChange(value as AppUsageRange)}
      className="shrink-0"
    >
      <TabsList className={USAGE_STATS_TABS_LIST_CLASS}>
        {APP_USAGE_RANGES.filter((option) => option !== "all").map((option) => (
          <TabsTrigger key={option} value={option} className={USAGE_STATS_TABS_TRIGGER_CLASS}>
            {intl.formatMessage({ id: `settings.usage.range.${option}` })}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
