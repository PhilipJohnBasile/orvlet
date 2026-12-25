import { TriangleAlert } from "lucide-react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useTaskCostUsage } from "@/hooks/useTaskCostUsage.js";
import {
  findServedModelMismatches,
  type ServedModelMismatch,
} from "@/lib/servingModelEndpoints.js";
import { useTaskCostRefreshStore } from "@/task-cost/taskCostRefreshStore.js";

/** The warning line itself (specs/model-cost-and-budgets.md, "Served-model warning"). */
export function ServedModelWarningView({
  mismatches,
}: {
  mismatches: readonly ServedModelMismatch[];
}) {
  const { intl } = useOrvletIntl();
  if (mismatches.length === 0) return null;
  const text = mismatches
    .map((mismatch) =>
      intl.formatMessage(
        { id: "chat.cost.servedModelWarning" },
        { served: mismatch.servedText, configured: mismatch.configuredModelId },
      ),
    )
    .join(" ");
  const servedBy = intl.formatMessage({ id: "chat.cost.servedModelWarningServedBy" });
  const configured = intl.formatMessage({ id: "chat.cost.servedModelWarningConfigured" });
  return (
    <span
      data-served-model-warning=""
      role="status"
      className="inline-flex min-w-0 shrink items-center gap-1 text-warning"
      title={text}
    >
      <TriangleAlert className="size-3.5 shrink-0" strokeWidth={1.33} aria-hidden="true" />
      {/* Model IDs in mono (DESIGN.md typography); the surrounding words stay in the UI font. */}
      <span className="min-w-0 truncate text-ui-xs">
        {mismatches.map((mismatch, index) => (
          <span key={`${mismatch.configuredModelId}:${mismatch.servedText}`}>
            {index > 0 ? " " : null}
            {servedBy} <span className="font-mono">{mismatch.servedText}</span> — {configured}{" "}
            <span className="font-mono">{mismatch.configuredModelId}</span>
          </span>
        ))}
      </span>
    </span>
  );
}

/**
 * The task header's served-model warning: from the same usage read as the cost badge, shown when
 * the server reported serving a model other than the configured one, naming both.
 */
export function ServedModelWarning({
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
  const usageVersion = useTaskCostRefreshStore((state) => state.versionBySessionId[taskId] ?? 0);
  const { usage } = useTaskCostUsage({
    workspacePath,
    workspaceIdentity,
    taskId,
    refreshKey: `${String(refreshKey)}:${usageVersion}`,
  });
  if (!usage?.models) return null;
  return (
    <ServedModelWarningView
      mismatches={findServedModelMismatches(
        usage.models,
        intl.formatMessage({ id: "chat.sessionInfo.unknownServedModel" }),
      )}
    />
  );
}
