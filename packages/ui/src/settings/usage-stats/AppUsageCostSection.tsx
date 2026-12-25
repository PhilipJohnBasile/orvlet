import type { AppUsageSnapshot } from "@orvlet/shared";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  formatCompactTokenUsage,
  resolveModelLabel,
} from "@/settings/usage-stats/usageStatsUiParts.js";

function costText(costUsd: number | null | undefined, unpricedTokens: number | undefined): string {
  return formatCostUsd(costUsd ?? undefined, {
    partial: costUsd != null && (unpricedTokens ?? 0) > 0,
  });
}

function directoryLabel(directory: string): string {
  const parts = directory.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? directory;
}

/**
 * Cost of the selected range, by model and by project (specs/model-cost-and-budgets.md "Showing
 * cost"). Costs were priced when each request completed; models without a price show `—`. Hosts
 * from earlier builds report no cost and the section is not shown.
 */
export function AppUsageCostSection({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { intl, locale } = useOrvletIntl();
  if (snapshot.summary.costUsd === undefined) return null;
  const projects = snapshot.projects ?? [];
  const repeatedNames = new Set(snapshot.models.filter((model, index) =>
    snapshot.models.some((other, otherIndex) => otherIndex !== index && other.modelId === model.modelId),
  ).map((model) => model.modelId));
  const rowClass = "flex min-w-0 items-center gap-3 py-1.5 text-ui-sm";
  return (
    <section className="space-y-4 rounded-xl bg-surface p-4" data-usage-cost-section="">
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "settings.usage.cost.title" })}
        </div>
        <div className="text-ui-lg font-medium tabular-nums text-foreground" data-usage-cost-total="">
          {costText(snapshot.summary.costUsd, snapshot.summary.unpricedTokens)}
        </div>
      </div>
      {snapshot.models.length > 0 ? (
        <div>
          <div className="mb-1 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.usage.cost.byModel" })}
          </div>
          <div className="divide-y divide-border">
            {snapshot.models.map((model) => (
              <div
                key={JSON.stringify([model.providerId ?? null, model.modelId])}
                className={rowClass}
                data-usage-cost-model={JSON.stringify([model.providerId ?? null, model.modelId])}
                data-total-tokens={model.totalTokens}
              >
                <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                  {resolveModelLabel(intl, model.modelId)}
                  {repeatedNames.has(model.modelId) ? ` (${model.providerId ?? "Unknown provider"})` : ""}
                </span>
                <span className="shrink-0 tabular-nums text-foreground-subtle">
                  {intl.formatMessage(
                    { id: "settings.usage.cost.tokens" },
                    { tokens: formatCompactTokenUsage(locale, model.totalTokens) },
                  )}
                </span>
                <span className="w-24 shrink-0 text-right tabular-nums text-foreground">
                  {costText(model.costUsd, model.unpricedTokens)}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {projects.length > 0 ? (
        <div>
          <div className="mb-1 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.usage.cost.byProject" })}
          </div>
          <div className="divide-y divide-border" data-usage-cost-projects="">
            {projects.map((project) => (
              <div key={project.directory} className={rowClass} title={project.directory}>
                <span className="min-w-0 flex-1 truncate text-foreground">
                  {directoryLabel(project.directory)}
                </span>
                <span className="shrink-0 tabular-nums text-foreground-subtle">
                  {intl.formatMessage(
                    { id: "settings.usage.cost.tokens" },
                    { tokens: formatCompactTokenUsage(locale, project.totalTokens) },
                  )}
                </span>
                <span className="w-24 shrink-0 text-right tabular-nums text-foreground">
                  {costText(project.costUsd, project.unpricedTokens)}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      <p className="text-ui-sm text-foreground-subtlest">
        {intl.formatMessage({ id: "settings.usage.cost.footnote" })}
      </p>
    </section>
  );
}
