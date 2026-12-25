import { useState } from "react";
import { formatCostSummary } from "@orvlet/shared/model-cost";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useTaskCostUsage } from "@/hooks/useTaskCostUsage.js";
import { TaskCostDialog } from "@/task-cost/TaskCostDialog.js";
import { useTaskCostRefreshStore } from "@/task-cost/taskCostRefreshStore.js";

/**
 * The task's cost in the task header (specs/model-cost-and-budgets.md "Showing cost"). Shown only
 * when a request of the task had a price; opens the same panel as `/cost`.
 */
export function TaskCostBadge({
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
  const [open, setOpen] = useState(false);
  const usageVersion = useTaskCostRefreshStore((state) => state.versionBySessionId[taskId] ?? 0);
  const { totalSummary: summary } = useTaskCostUsage({
    workspacePath,
    workspaceIdentity,
    taskId,
    refreshKey: `${String(refreshKey)}:${usageVersion}`,
  });
  if (!summary || summary.costUsd === undefined) return null;
  const costText = formatCostSummary(summary);
  const label = intl.formatMessage({ id: "chat.cost.headerLabel" }, { cost: costText });
  return (
    <>
      <ControlHintTooltip title={label}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-task-cost-badge=""
          aria-label={label}
          onClick={() => setOpen(true)}
          className="shrink-0 tabular-nums text-foreground-subtle"
        >
          {costText}
        </Button>
      </ControlHintTooltip>
      <TaskCostDialog
        open={open}
        onOpenChange={setOpen}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        taskId={taskId}
        refreshKey={refreshKey}
      />
    </>
  );
}
