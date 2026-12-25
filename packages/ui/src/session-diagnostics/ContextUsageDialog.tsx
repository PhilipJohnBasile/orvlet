import { Button } from "@/components/ui/button.js";
import { useLastModelRequestStore, type LastModelRequestTarget } from "@/store/lastModelRequestStore.js";
import {
  buildContextReport,
  CONTEXT_REPORT_SPLIT_NOTE,
  type ContextReportBreakdownItem,
} from "@orvlet/shared/session-diagnostics";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { formatContextWindowTokens } from "@/lib/tokenNumberFormat.js";

const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const percentFormat = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

export interface ContextUsageDialogUsage {
  usedTokens: number;
  maxTokens: number;
  autoCompactThresholdTokens: number | null;
  breakdown?: readonly ContextReportBreakdownItem[];
}

/**
 * `/context` (specs/context-and-doctor.md): how the task's last request filled the model's context
 * window, by part, and what is free. Read from the task's own usage state; nothing is sent.
 */
export function ContextUsageDialog({
  open,
  onOpenChange,
  usage,
  requestTarget,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  usage: ContextUsageDialogUsage | null | undefined;
  requestTarget?: LastModelRequestTarget;
}) {
  const report =
    usage && usage.usedTokens > 0
      ? buildContextReport({
          usedTokens: usage.usedTokens,
          windowTokens: usage.maxTokens,
          autoCompactThresholdTokens: usage.autoCompactThresholdTokens,
          ...(usage.breakdown ? { breakdown: usage.breakdown } : {}),
        })
      : undefined;
  const rows = report
    ? [
        ...report.categories.map((category) => ({
          id: category.id,
          label: category.label,
          tokens: category.tokens,
          percent: category.percentOfWindow,
        })),
        { id: "free", label: "Free", tokens: report.freeTokens, percent: report.freePercent },
      ]
    : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" data-context-usage-dialog="">
        <DialogHeader>
          <DialogTitle>Context usage</DialogTitle>
          <DialogDescription>
            {report
              ? `${integerFormat.format(report.usedTokens)} of ${formatContextWindowTokens(report.windowTokens)} tokens used (${percentFormat.format(report.usedPercent)}) by the last request.`
              : "How the last request filled the model's context window."}
          </DialogDescription>
        </DialogHeader>
        {requestTarget ? <Button variant="outline" size="sm" data-context-document-inspector="" onClick={() => {
          useLastModelRequestStore.getState().open(requestTarget);
          onOpenChange(false);
        }}>Inspect documents from the last request</Button> : null}
        {!report ? (
          <p className="text-ui-base text-foreground-subtle" data-context-usage-empty="">
            No model request has been made in this task yet. Context usage appears after the first reply.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="overflow-hidden rounded-md border border-border">
              <table className="w-full border-collapse text-ui-sm" data-context-usage-table="">
                <thead>
                  <tr className="border-b border-border text-left text-foreground-subtle">
                    <th className="px-3 py-2 font-medium">Part</th>
                    <th className="px-3 py-2 text-right font-medium">Tokens</th>
                    <th className="px-3 py-2 text-right font-medium">Of window</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      key={row.id}
                      className="border-b border-border last:border-b-0"
                      data-context-usage-row={row.id}
                    >
                      <td className="px-3 py-2 text-foreground">{row.label}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(row.tokens)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{percentFormat.format(row.percent)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-ui-sm text-foreground-subtlest">
              {report.categories.length > 0
                ? CONTEXT_REPORT_SPLIT_NOTE
                : "The runtime reported no breakdown for the last request; only the total is known."}
              {report.autoCompactThresholdTokens !== undefined
                ? ` Automatic compaction starts at ${integerFormat.format(report.autoCompactThresholdTokens)} tokens.`
                : ""}
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
