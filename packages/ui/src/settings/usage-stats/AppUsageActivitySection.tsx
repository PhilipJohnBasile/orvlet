import type { AppUsageSnapshot } from "@orvlet/shared";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import { AppUsageSessionExplorer } from "@/settings/usage-stats/AppUsageSessionExplorer.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  formatCompactNumber,
  formatCompactTokenUsage,
  formatPercent,
} from "@/settings/usage-stats/usageStatsUiParts.js";

const ROW_CLASS = "flex min-w-0 items-center gap-3 py-1.5 text-ui-sm";
const MAX_TOOL_ROWS = 12;
const MAX_TOP_TASK_ROWS = 10;

function folderName(directory: string): string {
  return directory.split(/[\\/]/).filter(Boolean).at(-1) ?? directory;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/**
 * Tool activity and top tasks of the selected range (specs/model-cost-and-budgets.md "Tool
 * activity and top tasks"): counted from local usage records, never from message text.
 */
export function AppUsageActivitySection({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { locale } = useOrvletIntl();
  const tools = snapshot.tools.slice(0, MAX_TOOL_ROWS);
  const busiest = tools.reduce((max, tool) => Math.max(max, tool.callCount), 0);
  const topTasks = snapshot.topTasks?.slice(0, MAX_TOP_TASK_ROWS);
  return (
    <>
      {tools.length > 0 ? (
        <section className="space-y-2 rounded-xl bg-surface p-4" data-usage-tool-activity="">
          <div className="flex items-baseline justify-between gap-3">
            <div className="text-ui-base font-medium text-foreground">Tool activity</div>
            <div className="text-ui-sm tabular-nums text-foreground-subtle">
              {formatCompactNumber(locale, snapshot.summary.toolCallCount)} calls
            </div>
          </div>
          <div className="divide-y divide-border">
            {tools.map((tool) => (
              <div key={tool.toolName} className={ROW_CLASS} data-usage-tool={tool.toolName}>
                <span className="w-40 shrink-0 truncate font-mono text-foreground">
                  {tool.toolName}
                </span>
                <span className="relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-border">
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-0 left-0 rounded-full bg-foreground-subtle"
                    style={{ width: `${busiest > 0 ? (tool.callCount / busiest) * 100 : 0}%` }}
                  />
                </span>
                <span className="w-16 shrink-0 text-right tabular-nums text-foreground">
                  {formatCompactNumber(locale, tool.callCount)}
                </span>
                <span
                  className="w-20 shrink-0 text-right tabular-nums text-foreground-subtle"
                  title="Calls that ended in an error"
                >
                  {tool.errorCount > 0
                    ? `${formatCompactNumber(locale, tool.errorCount)} (${formatPercent(locale, tool.errorRate)})`
                    : "no errors"}
                </span>
                <span
                  className="w-16 shrink-0 text-right tabular-nums text-foreground-subtle"
                  title="Average duration"
                >
                  {formatDuration(tool.avgDurationMs)}
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {topTasks && topTasks.length > 0 ? (
        <section className="space-y-2 rounded-xl bg-surface p-4" data-usage-top-tasks="">
          <div className="text-ui-base font-medium text-foreground">Top tasks</div>
          <div className="divide-y divide-border">
            {topTasks.map((task) => (
              <div
                key={task.sessionId}
                className={ROW_CLASS}
                title={task.directory}
                data-usage-top-task={task.sessionId}
              >
                <span className="min-w-0 flex-1 truncate text-foreground">
                  {task.title.trim() || "Untitled task"}
                </span>
                <span className="w-28 shrink-0 truncate text-foreground-subtle">
                  {folderName(task.directory)}
                </span>
                <span className="w-24 shrink-0 text-right tabular-nums text-foreground">
                  {formatCompactTokenUsage(locale, task.totalTokens)} tokens
                </span>
                <span className="w-24 shrink-0 text-right tabular-nums text-foreground-subtle">
                  {formatCompactNumber(locale, task.requestCount)}{" "}
                  {task.requestCount === 1 ? "request" : "requests"}
                </span>
                <span className="w-20 shrink-0 text-right tabular-nums text-foreground">
                  {formatCostUsd(task.costUsd ?? undefined, {
                    partial: task.costUsd != null && task.unpricedTokens > 0,
                  })}
                </span>
              </div>
            ))}
          </div>
          <p className="text-ui-sm text-foreground-subtlest">
            Tokens include each task's subagents. Only task titles and counts are read; no message
            text.
          </p>
        </section>
      ) : null}
      <AppUsageSessionExplorer snapshot={snapshot} />
    </>
  );
}
