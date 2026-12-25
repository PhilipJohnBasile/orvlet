import { type ComponentProps, useCallback, useMemo } from "react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "@/lib/orvletCharts.js";
import type { AppUsageSnapshot } from "@orvlet/shared";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  UsageEmptyState,
  formatCompactTokenUsage,
  formatDay,
  resolveModelLabel,
} from "@/settings/usage-stats/usageStatsUiParts.js";
import { getAppUsageModelChartColor } from "@/settings/usage-stats/appUsageChartPalette.js";

// The XAxis first point extends to both sides; the 8px margin from the plotting area border is less than half the date text length,
// Remove the first character in SVG; retain a 24px safe area on the right, so desktop and mobile Web can fully display short dates.
export const APP_USAGE_TREND_CHART_MARGIN = {
  top: 8,
  right: 24,
  left: 24,
} as const;

type DailyModelChartRow = {
  label: string;
  tooltipLabel: string;
  total: number;
} & Record<string, number | string>;

type ModelChartKey = {
  modelId: string | null;
  providerId?: string | null;
  key: string;
  color: string;
  label: string;
};
type UsageIntl = ReturnType<typeof useOrvletIntl>["intl"];
type ChartTooltipContentProps = ComponentProps<typeof ChartTooltipContent>;

export function filterDailyModelTooltipPayload<T extends { value?: unknown }>(
  payload: readonly T[] | undefined,
): T[] {
  // In Recharts, the multi-series tooltip payload includes all models for that day;
  // A model with 0 usage has no visible trend point; continuing to show it would mislead users into thinking hovering is effective.
  return (payload ?? []).filter((item) => {
    const value = typeof item.value === "number" ? item.value : Number(item.value);
    return Number.isFinite(value) && value > 0;
  });
}

export function resolveDailyModelTooltipTokenParts(
  locale: string,
  value: unknown,
  tokenUnit: string,
): { number: string; unit: string } {
  const numericValue = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numericValue)) {
    return { number: String(value), unit: "" };
  }
  return {
    number: formatCompactTokenUsage(locale, numericValue),
    unit: tokenUnit,
  };
}

function shouldShowDailyChartAxisLabel(index: number, total: number): boolean {
  if (total <= 14) {
    return true;
  }
  const step = total > 45 ? 7 : 5;
  return index === 0 || index === total - 1 || index % step === 0;
}

function createEmptyChartRow(label: string, tooltipLabel: string, modelKeys: ModelChartKey[]) {
  const row: DailyModelChartRow = {
    label,
    tooltipLabel,
    total: 0,
  };

  for (const model of modelKeys) {
    row[model.key] = 0;
  }

  return row;
}

function buildDailyModelChartData({
  snapshot,
  locale,
  modelKeys,
  modelKeyById,
}: {
  snapshot: AppUsageSnapshot;
  locale: string;
  modelKeys: ModelChartKey[];
  modelKeyById: Map<string, string>;
}): DailyModelChartRow[] {
  const rows = new Map<string, DailyModelChartRow>();

  // The App Usage 30d aggregation results are already daily; the old full dataset remains.
  // 30 days aggregated by week yields 5 points, so there is no continuous daily trend over the last 30 days.
  for (const day of snapshot.dailyModelUsage) {
    const label = formatDay(locale, day.date);
    const row = rows.get(day.date) ?? createEmptyChartRow(label, label, modelKeys);

    for (const model of day.models) {
      // A daily row without a provider keeps the unknown identity; it is never inferred from
      // the name. It matches a top model only when that model is unknown too.
      const key = modelKeyById.get(JSON.stringify([model.providerId ?? null, model.modelId]));
      if (key) {
        row[key] = Number(row[key] ?? 0) + model.totalTokens;
      }
      row.total += model.totalTokens;
    }

    rows.set(day.date, row);
  }

  return [...rows.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, row]) => row);
}

export function buildAppUsageDailyModelChartViewModel({
  intl,
  locale,
  snapshot,
}: {
  intl: UsageIntl;
  locale: string;
  snapshot: AppUsageSnapshot;
}) {
  const topModels = snapshot.models.slice(0, 6);
  // Any second row with the same name, plotted or not, makes the bare label ambiguous.
  const repeatedNames = new Set(snapshot.models.filter((model, index) =>
    snapshot.models.some((other, otherIndex) => otherIndex !== index && other.modelId === model.modelId),
  ).map((model) => model.modelId));
  const modelKeys = topModels.map((model, index) => ({
    modelId: model.modelId,
    providerId: model.providerId,
    key: `model${index}`,
    color: getAppUsageModelChartColor(index),
    label: `${resolveModelLabel(intl, model.modelId)}${repeatedNames.has(model.modelId) ? ` (${model.providerId ?? "Unknown provider"})` : ""}`,
  }));
  const modelKeyById = new Map(
    modelKeys.map((model) => [JSON.stringify([model.providerId ?? null, model.modelId]), model.key]),
  );
  const chartConfig = modelKeys.reduce<ChartConfig>((config, model) => {
    config[model.key] = {
      label: model.label,
      color: model.color,
    };
    return config;
  }, {});
  const chartData = buildDailyModelChartData({
    snapshot,
    locale,
    modelKeys,
    modelKeyById,
  });
  // Older remote agents can omit provider identity in daily rows. Those tokens remain part of the
  // day total but have no provider series; the chart says so instead of assigning them to a model.
  const representedUnknownIdentity = new Set(
    modelKeys
      .filter((model) => model.providerId == null)
      .map((model) => JSON.stringify([null, model.modelId])),
  );
  let unknownProviderDailyTokens = 0;
  for (const day of snapshot.dailyModelUsage) {
    for (const model of day.models) {
      if (model.providerId != null) continue;
      if (representedUnknownIdentity.has(JSON.stringify([null, model.modelId]))) continue;
      unknownProviderDailyTokens += model.totalTokens;
    }
  }
  let maxTokens = 0;
  // The picture is a separate sliding line rather than a sliding picture, using the daily total will put multiple models and (and not displayed models)
  // as being Y The axis top limit, which leads to the actual visible curve being pressed to the bottom; the coordinate range should only follow the single point peak of the visible sequence.
  for (const row of chartData) {
    for (const model of modelKeys) {
      maxTokens = Math.max(maxTokens, Number(row[model.key] ?? 0));
    }
  }

  return {
    topModels,
    modelKeys,
    chartConfig,
    chartData,
    maxTokens,
    unknownProviderDailyTokens,
  };
}

function DailyModelChartTooltipContent(props: ChartTooltipContentProps) {
  const filteredPayload = useMemo(
    () => filterDailyModelTooltipPayload(props.payload),
    [props.payload],
  );

  if (!props.active || filteredPayload.length === 0) {
    return null;
  }

  return <ChartTooltipContent {...props} payload={filteredPayload} />;
}

export function AppUsageDailyModelTrendChart({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { intl, locale } = useOrvletIntl();
  const { topModels, modelKeys, chartConfig, chartData, maxTokens, unknownProviderDailyTokens } = useMemo(
    // Recharts 3.8 sets data / legend / graphical item props Write inside store.
    // Here stabilize the derivative number and the configuration of the objects, to avoid re-rendering of the parent component due to repeated reference changes to the internal dispatch.
    () => buildAppUsageDailyModelChartViewModel({ intl, locale, snapshot }),
    [intl, locale, snapshot],
  );
  const shouldShowAxisLabel = useCallback(
    (_value: string, index: number) =>
      shouldShowDailyChartAxisLabel(index, chartData.length) ? _value : "",
    [chartData.length],
  );
  const formatTooltipLabel = useCallback(
    (_: unknown, payload: readonly { payload?: unknown }[]) => {
      const row = payload[0]?.payload as DailyModelChartRow | undefined;
      const total = typeof row?.total === "number" ? row.total : 0;
      return `${row?.tooltipLabel ?? ""} - ${formatCompactTokenUsage(locale, total)} ${intl.formatMessage(
        {
          id: "settings.usage.tokenUnit",
        },
      )}`;
    },
    [intl, locale],
  );
  const tokenUnit = intl.formatMessage({ id: "settings.usage.tokenUnit" });
  const formatTooltipItem = useCallback(
    (value: unknown, name: unknown, item: { color?: string }) => {
      const itemName = String(name);
      const label = chartConfig[itemName]?.label ?? itemName;
      const color = item.color ?? `var(--color-${itemName})`;
      const tokenValue = resolveDailyModelTooltipTokenParts(locale, value, tokenUnit);
      return (
        <>
          <span
            className="size-2 shrink-0 self-center rounded-full"
            style={{ backgroundColor: color }}
          />
          <div className="flex flex-1 items-center justify-between gap-3">
            <span className="text-foreground-subtle">{label}</span>
            <span className="flex items-baseline gap-1 text-foreground">
              <span className="font-mono font-medium tabular-nums">{tokenValue.number}</span>
              {tokenValue.unit ? (
                <span className="text-foreground-subtle">{tokenValue.unit}</span>
              ) : null}
            </span>
          </div>
        </>
      );
    },
    [chartConfig, locale, tokenUnit],
  );
  const tooltipContent = useMemo(
    () => (
      <DailyModelChartTooltipContent
        indicator="line"
        labelFormatter={formatTooltipLabel}
        formatter={formatTooltipItem}
      />
    ),
    [formatTooltipItem, formatTooltipLabel],
  );

  return (
    <section className="space-y-3 rounded-xl bg-surface p-4">
      <h3 className="text-ui-base font-medium text-foreground">
        {intl.formatMessage({ id: "settings.usage.dailyChartTitle" })}
      </h3>
      {unknownProviderDailyTokens > 0 ? (
        <p className="text-ui-sm text-foreground-subtle" role="status" data-testid="usage-daily-unknown-provider">
          {intl.formatMessage({ id: "settings.usage.dailyChartUnknownProvider" })}
        </p>
      ) : null}
      {maxTokens <= 0 ? (
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
          description={intl.formatMessage({
            id: "settings.usage.emptyDescription",
          })}
        />
      ) : (
        <div className="px-3 py-3">
          <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2" role="list">
            {topModels.map((model, index) => (
              <div
                key={modelKeys[index]!.key}
                className="flex min-w-0 items-center gap-2 text-ui-sm"
                role="listitem"
                data-usage-daily-model={JSON.stringify([model.providerId ?? null, model.modelId])}
              >
                <span
                  className="size-2.5 shrink-0 rounded-sm"
                  style={{
                    backgroundColor: getAppUsageModelChartColor(index),
                  }}
                />
                <span className="truncate text-foreground-subtle">
                  {modelKeys[index]!.label}
                </span>
              </div>
            ))}
          </div>
          <ChartContainer config={chartConfig} className="h-60 w-full">
            <LineChart accessibilityLayer data={chartData} margin={APP_USAGE_TREND_CHART_MARGIN}>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis
                dataKey="label"
                tickLine={false}
                axisLine={false}
                interval={0}
                minTickGap={0}
                tickMargin={8}
                tickFormatter={shouldShowAxisLabel}
              />
              <YAxis hide domain={[0, maxTokens]} allowDataOverflow />
              <ChartTooltip cursor={false} content={tooltipContent} />
              {modelKeys.map((model) => (
                <Line
                  key={model.key}
                  dataKey={model.key}
                  // x-monotone interpolation never overshoots between points, so a curve through
                  // non-negative daily totals cannot dip below the zero baseline.
                  type="monotoneX"
                  stroke={`var(--color-${model.key})`}
                  strokeWidth={2}
                  dot={false}
                  activeDot={{ r: 4 }}
                />
              ))}
            </LineChart>
          </ChartContainer>
        </div>
      )}
    </section>
  );
}
