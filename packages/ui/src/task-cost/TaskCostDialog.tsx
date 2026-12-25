import { SkeletonLines } from "@/components/ui/skeleton.js";
import { useMemo, useState, type ReactNode } from "react";
import { formatModelDisplayName } from "@orvlet/shared";
import { formatCostUsd, formatCostSummary } from "@orvlet/shared/model-cost";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useTaskCostUsage } from "@/hooks/useTaskCostUsage.js";
import { TaskCostCacheMisses } from "@/task-cost/TaskCostCacheMisses.js";
import { TaskCostAgentsTable } from "@/task-cost/TaskCostAgentsTable.js";
import { TaskCostAiTable } from "@/task-cost/TaskCostAiTable.js";
import { TaskCostBudgetForm, type TaskBudgetLimits } from "@/task-cost/TaskCostBudgetForm.js";

const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/**
 * `/cost` (specs/model-cost-and-budgets.md): the task's recorded tokens and cost per serving model.
 * Local only; nothing is sent to the model. Models without a price show `—`.
 */
export function TaskCostDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  taskId,
  refreshKey,
  onSetBudget,
  onSetSuggestions,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null;
  refreshKey?: unknown;
  /** Saves (null removes) the task budget across every AI and child (row 3231); absent: the budget cannot be set here. */
  onSetBudget?: (limits: TaskBudgetLimits | null) => Promise<void>;
  /** Turns suggestions of an AI for the next turn on or off for this task (row 3233). */
  onSetSuggestions?: (enabled: boolean) => Promise<void>;
}) {
  const [budgetSaves, setBudgetSaves] = useState(0);
  // The switch moves at once; the saved state is read back after the command (row 3233).
  const [suggestionsOverride, setSuggestionsOverride] = useState<boolean | null>(null);
  const usageRefreshKey = useMemo(() => ({ refreshKey, budgetSaves }), [refreshKey, budgetSaves]);
  const { intl } = useOrvletIntl();
  const { usage, summary, totalSummary, loading, error } = useTaskCostUsage({
    workspacePath,
    workspaceIdentity,
    taskId,
    refreshKey: usageRefreshKey,
    enabled: open,
  });
  const models = usage?.models ?? [];
  // Per agent only when the task had subagents or workflow actors that recorded requests.
  const agents = (usage?.agents?.length ?? 0) > 1 ? usage!.agents! : [];
  const title = intl.formatMessage({ id: "chat.cost.title" });

  let body: ReactNode;
  if (!taskId) {
    body = <p className="text-ui-base text-foreground-subtle">{intl.formatMessage({ id: "chat.cost.noTask" })}</p>;
  } else if (error) {
    body = (
      <p className="text-ui-base text-destructive" role="alert">
        {intl.formatMessage({ id: "chat.cost.failed" }, { error })}
      </p>
    );
  } else if (!usage && loading) {
    body = <SkeletonLines widths={[80, 60, 70]} label={intl.formatMessage({ id: "common.loading" })} />;
  } else if (usage && !usage.models) {
    body = <p className="text-ui-base text-foreground-subtle">{intl.formatMessage({ id: "chat.cost.unsupportedHost" })}</p>;
  } else if (models.length === 0 && !usage?.cacheMisses?.length && !usage?.ai) {
    body = <p className="text-ui-base text-foreground-subtle">{intl.formatMessage({ id: "chat.cost.empty" })}</p>;
  } else {
    body = (
      <div className="space-y-3">
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full min-w-[32rem] border-collapse text-ui-sm" data-task-cost-table="">
            <thead>
              <tr className="border-b border-border text-left text-foreground-subtle">
                <th className="px-3 py-2 font-medium">{intl.formatMessage({ id: "chat.cost.model" })}</th>
                <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.requests" })}</th>
                <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.input" })}</th>
                <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.output" })}</th>
                <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.cost" })}</th>
              </tr>
            </thead>
            <tbody>
              {models.map((row) => (
                <tr
                  key={`${row.providerId}\u0000${row.modelId}`}
                  className="border-b border-border last:border-b-0"
                  data-task-cost-row={row.modelId}
                >
                  <td className="max-w-[14rem] px-3 py-2">
                    <div className="truncate font-mono text-foreground" title={row.modelId}>
                      {formatModelDisplayName(row.modelId)}
                    </div>
                    <div className="truncate text-ui-xs text-foreground-subtlest" title={row.providerId}>
                      {row.providerId}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(row.requestCount)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {integerFormat.format(row.inputTokens)}
                    {row.cacheReadTokens > 0 ? (
                      <div className="text-ui-xs text-foreground-subtlest">
                        {intl.formatMessage(
                          { id: "chat.cost.cached" },
                          { count: integerFormat.format(row.cacheReadTokens) },
                        )}
                      </div>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(row.outputTokens)}</td>
                  <td className="px-3 py-2 text-right tabular-nums" data-task-cost-value="">
                    {formatCostUsd(row.costUsd ?? undefined, {
                      partial: row.costUsd != null && row.unpricedTokens > 0,
                    })}
                  </td>
                </tr>
              ))}
            </tbody>
            {summary ? (
              <tfoot>
                <tr className="border-t border-border font-medium text-foreground">
                  <td className="px-3 py-2">{intl.formatMessage({ id: "chat.cost.total" })}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(summary.requestCount)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(summary.inputTokens)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(summary.outputTokens)}</td>
                  <td className="px-3 py-2 text-right tabular-nums" data-task-cost-total="">
                    {formatCostSummary(summary)}
                  </td>
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
        {usage?.ai ? <TaskCostAiTable ai={usage.ai} /> : null}
        {usage?.ai && onSetBudget ? (
          <TaskCostBudgetForm
            key={JSON.stringify(usage.ai.budget ?? null)}
            budget={usage.ai.budget}
            onSave={async (limits) => {
              await onSetBudget(limits);
              setBudgetSaves((count) => count + 1);
            }}
          />
        ) : null}
        {usage?.ai && onSetSuggestions ? (
          <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle" data-testid="task-ai-suggestions-row">
            <input
              type="checkbox"
              data-testid="task-ai-suggestions-toggle"
              checked={suggestionsOverride ?? usage.ai.suggestion?.state !== "off"}
              onChange={(event) => {
                const enabled = event.target.checked;
                setSuggestionsOverride(enabled);
                void onSetSuggestions(enabled)
                  .then(() => setBudgetSaves((count) => count + 1))
                  .catch(() => setSuggestionsOverride(null));
              }}
            />
            {intl.formatMessage({ id: "chat.cost.suggestions" })}
          </label>
        ) : null}
        {agents.length > 0 ? <TaskCostAgentsTable agents={agents} /> : null}
        {agents.length > 0 && totalSummary ? (
          <p className="text-ui-sm font-medium text-foreground" data-task-cost-with-agents="">
            {intl.formatMessage(
              { id: "chat.cost.totalWithAgents" },
              { cost: formatCostSummary(totalSummary) },
            )}
          </p>
        ) : null}
        {usage?.cacheMisses?.length ? (
          <TaskCostCacheMisses misses={usage.cacheMisses} truncated={usage.cacheMissesTruncated} />
        ) : null}
        {summary && summary.unpricedTokens > 0 ? (
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage(
              { id: "chat.cost.unpricedNote" },
              { count: integerFormat.format(summary.unpricedTokens) },
            )}
          </p>
        ) : null}
        <p className="text-ui-sm text-foreground-subtlest">{intl.formatMessage({ id: "chat.cost.footnote" })}</p>
      </div>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-task-cost-dialog="">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{intl.formatMessage({ id: "chat.cost.description" })}</DialogDescription>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}
