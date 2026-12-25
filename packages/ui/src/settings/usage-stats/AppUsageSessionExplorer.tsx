import { useMemo, useState } from "react";
import type { AppUsageSnapshot } from "@orvlet/shared";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatCompactNumber, formatCompactTokenUsage } from "@/settings/usage-stats/usageStatsUiParts.js";
import {
  DEFAULT_USAGE_SESSION_FILTER,
  filterUsageSessions,
  formatUsageSessionSpan,
  type UsageSessionSort,
} from "@/settings/usage-stats/usageSessionExplorerModel.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const ROW_CLASS = "flex min-w-0 items-center gap-3 py-1.5 text-ui-sm";

function folderName(directory: string): string {
  return directory.split(/[\\/]/).filter(Boolean).at(-1) ?? directory;
}

/**
 * Every chat of the selected range with its tokens, responses, errors and time span, filterable by
 * title or folder (specs/model-cost-and-budgets.md "Session explorer"). Counted from local usage
 * records on this Mac; no message text is read.
 */
export function AppUsageSessionExplorer({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { locale } = useOrvletIntl();
  const [filter, setFilter] = useState(DEFAULT_USAGE_SESSION_FILTER);
  const rows = snapshot.topTasks ?? [];
  const shown = useMemo(() => filterUsageSessions(rows, filter), [rows, filter]);
  if (rows.length === 0) return null;
  return (
    <section className="space-y-2 rounded-xl bg-surface p-4" data-usage-session-explorer="">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-ui-base font-medium text-foreground">Sessions</div>
        <div className="flex flex-wrap items-center gap-3 text-ui-sm">
          <input
            type="search"
            aria-label="Filter sessions by title or folder"
            placeholder="Filter by title or folder"
            value={filter.query}
            onChange={(event) => setFilter({ ...filter, query: event.target.value })}
            className="h-7 w-48 rounded-md border border-input-border bg-transparent px-2 text-foreground"
            data-usage-session-filter=""
          />
          <label className="flex items-center gap-1.5 text-foreground-subtle">
            <input
              type="checkbox"
              checked={filter.errorsOnly}
              onChange={(event) => setFilter({ ...filter, errorsOnly: event.target.checked })}
              data-usage-session-errors-only=""
            />
            With errors
          </label>
          <Select value={filter.sort} onValueChange={(nextValue) => setFilter({ ...filter, sort: nextValue as UsageSessionSort })}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Sort sessions" data-usage-session-sort="">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value="tokens">Most tokens</SelectItem>
            <SelectItem value="recent">Most recent</SelectItem>
            <SelectItem value="errors">Most errors</SelectItem>
          </SelectContent>
</Select>
        </div>
      </div>
      <div className="max-h-80 divide-y divide-border overflow-y-auto">
        {shown.map((task) => (
          <div key={task.sessionId} className={ROW_CLASS} title={task.directory} data-usage-session={task.sessionId}>
            <span className="min-w-0 flex-1 truncate text-foreground">{task.title.trim() || "Untitled task"}</span>
            <span className="w-24 shrink-0 truncate text-foreground-subtle">{folderName(task.directory)}</span>
            <span className="w-24 shrink-0 text-right tabular-nums text-foreground">
              {formatCompactTokenUsage(locale, task.totalTokens)} tokens
            </span>
            <span className="w-24 shrink-0 text-right tabular-nums text-foreground-subtle">
              {formatCompactNumber(locale, task.requestCount)} {task.requestCount === 1 ? "response" : "responses"}
            </span>
            <span className="w-20 shrink-0 text-right tabular-nums text-foreground-subtle" title="Requests that ended in an error">
              {(task.errorCount ?? 0) > 0 ? `${formatCompactNumber(locale, task.errorCount ?? 0)} errors` : "no errors"}
            </span>
            <span className="w-24 shrink-0 text-right tabular-nums text-foreground-subtle" title="First to last request in this range">
              {formatUsageSessionSpan(task)}
            </span>
            <span className="w-16 shrink-0 text-right tabular-nums text-foreground">
              {formatCostUsd(task.costUsd ?? undefined, { partial: task.costUsd != null && task.unpricedTokens > 0 })}
            </span>
          </div>
        ))}
        {shown.length === 0 ? <div className="py-3 text-ui-sm text-foreground-subtle" data-usage-session-empty="">No session matches.</div> : null}
      </div>
      <p className="text-ui-sm text-foreground-subtlest">
        {shown.length} of {rows.length} sessions. Tokens include each session's subagents. Computed on this Mac from
        local usage records; no message text is read.
      </p>
    </section>
  );
}
