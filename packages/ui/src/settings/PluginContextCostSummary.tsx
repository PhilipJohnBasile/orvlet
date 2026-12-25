import { estimatePluginContextCost } from "@orvlet/shared/plugin-context-cost";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { PluginComponentDisplayGroup } from "@/settings/PluginComponentGroups.js";

/**
 * What the plugin adds, counted by kind, and the estimated tokens it puts in every task (row 1772,
 * specs/plugin-component-inventory.md). Shown before install and for installed plugins alike.
 */
export function PluginContextCostSummary({ groups }: { groups: PluginComponentDisplayGroup[] }) {
  const { intl } = useOrvletIntl();
  const cost = estimatePluginContextCost(groups);
  const inventory = (["agent", "command", "skill", "function", "hook", "mcp", "lsp"] as const)
    .filter((kind) => cost.counts[kind] > 0)
    .map((kind) =>
      intl.formatMessage({ id: `settings.plugins.cost.kind.${kind}` }, { count: String(cost.counts[kind]) }),
    )
    .join(", ");
  return (
    <section
      data-testid="plugin-store-context-cost"
      data-per-task-tokens={cost.perTaskTokens}
      className="rounded-xl bg-surface px-4 py-3 text-ui-base"
    >
      <div className="font-medium text-foreground">
        {intl.formatMessage({ id: "settings.plugins.cost.adds" }, { inventory })}
      </div>
      <div className="mt-1 text-foreground-subtle">
        {intl.formatMessage(
          { id: "settings.plugins.cost.estimate" },
          { tokens: String(cost.perTaskTokens), skills: String(cost.skillTokens), agents: String(cost.agentTokens) },
        )}
        {cost.connectedServers > 0
          ? ` ${intl.formatMessage({ id: "settings.plugins.cost.servers" }, { count: String(cost.connectedServers) })}`
          : ""}
      </div>
    </section>
  );
}
