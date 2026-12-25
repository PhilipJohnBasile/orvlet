import type { OrvletTaskAiUsage } from "@orvlet/shared";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** Tokens, time and cost the way the task view shows them; an AI that reported nothing is "unknown", never zero (row 3231). */
export function formatAiTokens(tokens: number | null): string {
  return tokens === null ? "unknown" : integerFormat.format(tokens);
}
export function formatAiDuration(ms: number | null): string {
  if (ms === null) return "unknown";
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/**
 * `/cost` "By AI" (specs/multi-ai-chat.md, "Usage and budget across AIs"): one line per AI the task used, its subagents as one
 * line, and the total across all of them.
 */
export function TaskCostAiTable({ ai }: { ai: OrvletTaskAiUsage }) {
  const { intl } = useOrvletIntl();
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="w-full min-w-[32rem] border-collapse text-ui-sm" data-task-cost-ai="">
        <caption className="px-3 pt-2 text-left text-ui-sm font-medium text-foreground-subtle">
          {intl.formatMessage({ id: "chat.cost.byAi" })}
        </caption>
        <thead>
          <tr className="border-b border-border text-left text-foreground-subtle">
            <th className="px-3 py-2 font-medium">{intl.formatMessage({ id: "chat.cost.ai" })}</th>
            <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.runs" })}</th>
            <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.tokens" })}</th>
            <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.time" })}</th>
            <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.cost" })}</th>
          </tr>
        </thead>
        <tbody>
          {ai.perAi.map((line) => (
            <tr key={line.aiId} className="border-b border-border last:border-b-0" data-task-cost-ai-line={line.aiId} data-usage={line.usage}>
              <td className="max-w-[16rem] truncate px-3 py-2 text-foreground">{line.title}</td>
              <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(line.runs)}</td>
              <td className="px-3 py-2 text-right tabular-nums" data-task-cost-ai-tokens="">
                {formatAiTokens(line.totalTokens)}
                {line.usage === "partial" ? ` (${intl.formatMessage({ id: "chat.cost.partial" })})` : ""}
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{formatAiDuration(line.durationMs)}</td>
              <td className="px-3 py-2 text-right tabular-nums">
                {line.costUsd === null ? intl.formatMessage({ id: "chat.cost.unknown" }) : formatCostUsd(line.costUsd)}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-border font-medium text-foreground" data-task-cost-ai-total="">
            <td className="px-3 py-2">{intl.formatMessage({ id: "chat.cost.total" })}</td>
            <td className="px-3 py-2" />
            <td className="px-3 py-2 text-right tabular-nums">{formatAiTokens(ai.total.totalTokens)}</td>
            <td className="px-3 py-2 text-right tabular-nums">{formatAiDuration(ai.total.durationMs)}</td>
            <td className="px-3 py-2 text-right tabular-nums">
              {ai.total.costUsd === null ? intl.formatMessage({ id: "chat.cost.unknown" }) : formatCostUsd(ai.total.costUsd)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
