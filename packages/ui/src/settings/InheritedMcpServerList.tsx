// Read-only list of MCP servers inherited from other agent tools, on the MCP settings page
// (specs/config-inheritance.md, "Interface"). Review, approval and switches stay on
// Settings → Instructions & rules.
import { useMemo } from "react";
import { INHERITED_TOOL_LABELS } from "@orvlet/shared/config-inheritance";
import { Badge } from "@/components/ui/badge.js";
import { useConfigInheritance } from "@/hooks/useConfigInheritance.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SettingsResourceGroupHeader, SettingsResourceList } from "@/settings/SettingsResourceGroup.js";
import { buildInheritedMcpServerRows } from "@/settings/inheritedMcpServers.js";

const STATUS_BADGE = {
  active: "secondary",
  shadowed: "outline",
  blocked: "destructive",
  off: "outline",
  needsApproval: "outline",
  notLoaded: "outline",
} as const;

export function InheritedMcpServerList({
  workspacePath,
  workspaceIdentity,
  searchQuery,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  searchQuery?: string;
}) {
  const { intl } = useOrvletIntl();
  const { state } = useConfigInheritance({ workspacePath, workspaceIdentity });
  const rows = useMemo(
    () => (state.kind === "ready" ? buildInheritedMcpServerRows(state.snapshot, searchQuery) : []),
    [searchQuery, state],
  );
  if (rows.length === 0) return null;
  return (
    <section className="space-y-4" data-mcp-plugin-group="inherited" data-testid="mcp-inherited-servers">
      <SettingsResourceGroupHeader
        count={rows.length}
        title={intl.formatMessage({ id: "settings.mcp.inherited.title" })}
      />
      <p className="text-ui-sm leading-5 text-foreground-subtle">
        {intl.formatMessage({ id: "settings.mcp.inherited.description" })}
      </p>
      <SettingsResourceList
        items={rows}
        getKey={(row) => row.id}
        renderItem={(row) => (
          <div
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3"
            data-mcp-inherited-status={row.status}
            data-mcp-inherited-approval={row.approval}
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="truncate text-ui-base font-medium text-foreground">{row.name}</span>
                <Badge variant={STATUS_BADGE[row.status]}>
                  {intl.formatMessage({ id: `settings.instructionsRules.status.${row.status}` })}
                </Badge>
              </div>
              <div className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage(
                  {
                    id:
                      row.scope === "project"
                        ? "settings.instructionsRules.originProject"
                        : "settings.instructionsRules.originUser",
                  },
                  { tool: INHERITED_TOOL_LABELS[row.tool] },
                )}{" "}
                · <span className="font-mono break-all">{row.displayPath}</span>
              </div>
              <div className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: `settings.mcp.inherited.approval.${row.approval}` })}
                {row.statusReason ? ` · ${row.statusReason}` : ""}
              </div>
              {row.target ? (
                <div className="truncate font-mono text-ui-sm text-foreground-subtlest">
                  {row.transport} · {row.target}
                </div>
              ) : null}
            </div>
          </div>
        )}
      />
    </section>
  );
}
