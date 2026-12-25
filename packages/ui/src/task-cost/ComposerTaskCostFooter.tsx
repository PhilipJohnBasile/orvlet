import { formatCostSummary } from "@orvlet/shared/model-cost";
import { ContextContentFooter } from "@/components/ai-elements/context.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useTaskCostUsage } from "@/hooks/useTaskCostUsage.js";

/**
 * "Task cost" row of the composer's context card (specs/model-cost-and-budgets.md). Mounted only
 * while the card is open, so usage is read on demand. `—` when no request had a price.
 */
export function ComposerTaskCostFooter({
  workspacePath,
  workspaceIdentity,
  taskId,
  refreshKey,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  refreshKey?: unknown;
}) {
  const { intl } = useOrvletIntl();
  const { totalSummary: summary, usage } = useTaskCostUsage({
    workspacePath,
    workspaceIdentity,
    taskId,
    refreshKey,
  });
  // Hosts from earlier builds report no per-model usage; show nothing rather than a guess.
  if (!usage?.models || !summary) return null;
  return (
    <ContextContentFooter
      data-composer-task-cost=""
      className="rounded-b-lg"
      label={intl.formatMessage({ id: "chat.cost.taskCost" })}
      value={formatCostSummary(summary)}
    />
  );
}
