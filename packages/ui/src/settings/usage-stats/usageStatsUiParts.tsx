import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";
import { formatModelDisplayName, type AppUsageRange } from "@orvlet/shared";

export const RANGE_OPTIONS: AppUsageRange[] = ["7d", "30d"];
export const USAGE_STATS_TABS_LIST_CLASS =
  "flex h-7 rounded-lg bg-surface-hover p-0.5 group-data-horizontal/tabs:h-7";
export const USAGE_STATS_TABS_TRIGGER_CLASS =
  "h-6 flex-none justify-center rounded-md border-transparent bg-transparent px-2.5 py-0 text-ui-sm font-medium text-foreground-subtle data-active:border-transparent data-active:bg-background data-active:text-foreground data-active:shadow-sm dark:data-active:border-transparent dark:data-active:bg-background";

export function formatCompactNumber(_legacyLocale: string, value: number): string {
  if (!Number.isFinite(value)) {
    return "--";
  }
  return new Intl.NumberFormat("en-US", {
    notation: value >= 1000 ? "compact" : "standard",
    maximumFractionDigits: value >= 1000 ? 1 : 0,
  }).format(value);
}

export function formatCompactTokenUsage(locale: string, value: number): string {
  return formatCompactTokenNumber(locale, value);
}

export function formatSummaryCompactTokenUsage(locale: string, value: number): string {
  return formatCompactTokenUsage(locale, value);
}

export function formatPercent(_legacyLocale: string, value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "percent",
    maximumFractionDigits: value >= 0.1 ? 0 : 1,
  }).format(value);
}

export function formatDay(_legacyLocale: string, dateKey: string | null): string {
  if (!dateKey) {
    return "--";
  }
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    // Invalid dates from a provider must not crash the entire chart.
    return dateKey;
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  }).format(date);
}

export function formatFullDay(_legacyLocale: string, dateKey: string | null): string {
  if (!dateKey) {
    return "--";
  }
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    return dateKey;
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(date);
}

export function formatMonth(_legacyLocale: string, dateKey: string): string {
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    return dateKey.slice(5, 7);
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
  }).format(date);
}

export function resolveModelLabel(
  intl: ReturnType<typeof useOrvletIntl>["intl"],
  modelId: string | null,
): string {
  const id = modelId?.trim();
  // A llama.cpp file-path id reads as its file name (specs/provider-neutral-models.md).
  return id ? formatModelDisplayName(id) : intl.formatMessage({ id: "settings.usage.unknownModel" });
}

export function UsageEmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center">
      <div className="text-ui-base font-medium text-foreground">{title}</div>
      <div className="mt-2 text-ui-base text-foreground-subtle">{description}</div>
    </div>
  );
}
