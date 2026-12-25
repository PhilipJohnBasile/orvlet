// Local verification of a planned task's result (row 2777). It reads the projected plan and the
// recorded tool calls; no model request and no network call.
import { CheckCircle2Icon, AlertTriangleIcon } from "lucide-react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { verifyPlannedTask } from "@orvlet/shared";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function TaskVerificationNotice({ snapshot }: { snapshot: ConversationSnapshot | null }) {
  const { intl } = useOrvletIntl();
  const steps = (snapshot?.plan?.items ?? []).map((item) => ({
    content: item.content,
    status: item.status === "inProgress" ? ("in_progress" as const) : item.status,
  }));
  if (steps.length === 0) return null;
  const rows = snapshot?.rows.window ?? [];
  const toolCalls = rows.flatMap((row) =>
    row.kind === "toolCall"
      ? [
          {
            name: row.toolName,
            status:
              row.status === "success"
                ? ("completed" as const)
                : row.status === "error"
                  ? ("error" as const)
                  : row.status === "running" || row.status === "pendingApproval" || row.status === "inputStreaming"
                    ? ("running" as const)
                    : ("pending" as const),
          },
        ]
      : [],
  );
  const verification = verifyPlannedTask({ steps, toolCalls });
  if (!verification.planned) return null;
  const summary = verification.checks.map((check) => check.label).join("; ");
  const Icon = verification.ok ? CheckCircle2Icon : AlertTriangleIcon;
  return (
    <div
      data-testid="task-verification"
      data-verified={verification.ok ? "true" : "false"}
      role="status"
      aria-label={intl.formatMessage({ id: "chat.largeTask.verification.title" })}
      className={`mx-auto mb-1 flex w-full max-w-3xl items-start gap-1.5 px-2 text-ui-xs ${
        verification.ok ? "text-foreground-subtle" : "text-warning"
      }`}
    >
      <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>
        {intl.formatMessage(
          { id: verification.ok ? "chat.largeTask.verification.ok" : "chat.largeTask.verification.review" },
          { summary },
        )}
      </span>
    </div>
  );
}
