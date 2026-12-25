import type { OrvletTaskTokenUsageAgent } from "@orvlet/shared";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** "general-purpose · agent_5a2c752a": the agent's type and short id, never its prompt. */
export function taskCostAgentLabel(row: Pick<OrvletTaskTokenUsageAgent, "agentType" | "sessionId">): string {
  const agentId = /subagent_(agent_[0-9A-Za-z]{1,8})/u.exec(row.sessionId)?.[1] ?? row.sessionId.slice(0, 24);
  return `${row.agentType.trim() || "subagent"} · ${agentId}`;
}

/**
 * `/cost` "By agent" (specs/model-cost-and-budgets.md, "Per agent"): the task's own session and
 * each subagent or workflow actor, indented by depth, with its own requests, tokens and cost.
 */
export function TaskCostAgentsTable({ agents }: { agents: readonly OrvletTaskTokenUsageAgent[] }) {
  const { intl } = useOrvletIntl();
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="w-full min-w-[32rem] border-collapse text-ui-sm" data-task-cost-agents="">
        <caption className="px-3 pt-2 text-left text-ui-sm font-medium text-foreground-subtle">
          {intl.formatMessage({ id: "chat.cost.byAgent" })}
        </caption>
        <thead>
          <tr className="border-b border-border text-left text-foreground-subtle">
            <th className="px-3 py-2 font-medium">{intl.formatMessage({ id: "chat.cost.agent" })}</th>
            <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.requests" })}</th>
            <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.input" })}</th>
            <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.output" })}</th>
            <th className="px-3 py-2 text-right font-medium">{intl.formatMessage({ id: "chat.cost.cost" })}</th>
          </tr>
        </thead>
        <tbody>
          {agents.map((row) => (
            <tr key={row.sessionId} className="border-b border-border last:border-b-0" data-task-cost-agent={row.sessionId}>
              <td className="max-w-[16rem] px-3 py-2" style={{ paddingLeft: `${0.75 + Math.min(row.depth, 4)}rem` }}>
                <div className="truncate text-foreground" title={row.sessionId}>
                  {row.depth === 0 ? intl.formatMessage({ id: "chat.cost.mainAgent" }) : taskCostAgentLabel(row)}
                </div>
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(row.requestCount)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(row.inputTokens)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{integerFormat.format(row.outputTokens)}</td>
              <td className="px-3 py-2 text-right tabular-nums" data-task-cost-agent-value="">
                {formatCostUsd(row.costUsd ?? undefined, { partial: row.costUsd != null && row.unpricedTokens > 0 })}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
