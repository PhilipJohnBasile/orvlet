import { useMemo } from "react";
import { describeMcpAccessMode, MCP_ACCESS_MODES, type McpAccessMode } from "@orvlet/shared/mcp-access";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import type { RemoteMcpClientView } from "@/settings/remoteMcpEndpoint.js";

const MODE_LABEL: Record<McpAccessMode, string> = { read: "Read only", supervised: "Supervised", full: "Full" };

/**
 * Access of one approved MCP client (specs/remote-mcp-access-modes.md): read only until the user picks
 * Supervised or Full here, and the projects the client may start tasks in and steer tasks of.
 */
export function RemoteMcpAccessControls({
  client,
  busy,
  onChange,
}: {
  client: RemoteMcpClientView;
  busy: boolean;
  onChange(access: { mode: McpAccessMode; workspaces: string[] }): void;
}) {
  const projects = useAgentManagerProjects("No project");
  const rows = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ key: string; name: string }> = [];
    for (const project of projects) {
      if (project.isNoProject) continue;
      const key = workspaceKeyOf(project);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ key, name: project.hostLabel ? `${project.label} (${project.hostLabel})` : project.label });
    }
    return list;
  }, [projects]);
  const { mode, workspaces } = client.access;
  return (
    <>
      <SettingsRow
        label="Access"
        description={describeMcpAccessMode(mode)}
        controlLayout="wide"
        control={
          <Select value={mode} disabled={busy} onValueChange={(next) => onChange({ mode: next as McpAccessMode, workspaces })}>
            <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Access mode" data-testid={`remote-mcp-mode-${client.grantId}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MCP_ACCESS_MODES.map((option) => (
                <SelectItem key={option} value={option}>
                  {MODE_LABEL[option]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {mode === "read" ? null : rows.length === 0 ? (
        <p className="px-4 py-3 text-ui-base text-foreground-subtle">Open a project in this window to give this client access to it.</p>
      ) : (
        rows.map((row) => (
          <SwitchRow
            key={row.key}
            label={row.name}
            description={row.key}
            checked={workspaces.includes(row.key)}
            disabled={busy}
            testId={`remote-mcp-scope-${client.grantId}-${row.name}`}
            onChange={(checked) => onChange({ mode, workspaces: checked ? [...workspaces, row.key] : workspaces.filter((key) => key !== row.key) })}
          />
        ))
      )}
    </>
  );
}
