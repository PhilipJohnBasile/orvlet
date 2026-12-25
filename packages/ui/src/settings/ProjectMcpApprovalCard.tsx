// Settings → MCP → Project MCP servers (specs/tool-approvals.md, "Project MCP servers"): servers
// the project's own files declare start only in a trusted folder and after the user approves
// exactly what they run. The card lists them by name and command (or URL) with the names of their
// environment variables and headers, approves all pending ones at once and revokes one.
import { useMemo, useState } from "react";
import type { OrvletMcpServerStatusSnapshot } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { logger } from "@/logger.js";
import { SettingsResourceGroupHeader, SettingsResourceList } from "@/settings/SettingsResourceGroup.js";
import {
  PROJECT_MCP_ROW_STATUS,
  buildProjectMcpApprovalRows,
  type ProjectMcpApprovalRow,
} from "@/settings/projectMcpApprovalRows.js";
import type { IMcpSyncService } from "@orvlet/services";

export function ProjectMcpApprovalCard({
  statuses,
  workspacePath,
  workspaceIdentity,
  service,
  onChanged,
}: {
  statuses: Record<string, OrvletMcpServerStatusSnapshot>;
  workspacePath: string;
  workspaceIdentity?: string;
  service: Pick<IMcpSyncService, "updateProjectMcpApprovals">;
  onChanged: () => Promise<void>;
}) {
  const rows = useMemo(() => buildProjectMcpApprovalRows(statuses), [statuses]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (rows.length === 0) return null;
  const folderUntrusted = rows.some((row) => row.reason === "folder_untrusted");
  const pending = rows.filter((row) => !row.approved && row.reason !== "folder_untrusted");

  const update = async (change: { approve?: ProjectMcpApprovalRow[]; revoke?: string[] }) => {
    if (!service.updateProjectMcpApprovals) {
      setError("Approving project MCP servers is not available for this project.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await service.updateProjectMcpApprovals({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        approve: (change.approve ?? []).map((row) => ({ name: row.name, fingerprint: row.fingerprint })),
        revoke: change.revoke ?? [],
      });
      await onChanged();
    } catch (updateError) {
      logger.warn("[ProjectMcpApproval] update failed", updateError);
      setError(updateError instanceof Error ? updateError.message : String(updateError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-4" data-testid="mcp-project-approvals">
      <SettingsResourceGroupHeader count={rows.length} title="Project MCP servers" />
      <p className="text-ui-sm leading-5 text-foreground-subtle">
        This project's own files declare these servers. A server runs a command on this Mac (or sends
        requests to its URL) as soon as a task starts, so it starts only in a trusted folder and after you
        approve it. If its command, arguments, environment or URL change, it needs approval again.
      </p>
      {folderUntrusted ? (
        <p className="text-ui-sm leading-5 text-foreground" data-testid="mcp-project-approvals-untrusted">
          This folder is not trusted, so its MCP servers do not start. Trust it in Settings → Hooks first.
        </p>
      ) : null}
      {error ? <p className="text-ui-sm leading-5 text-destructive">{error}</p> : null}
      <SettingsResourceList
        items={rows}
        getKey={(row) => row.name}
        renderItem={(row) => (
          <div
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3"
            data-mcp-project-server={row.name}
            data-mcp-project-status={row.approved ? "approved" : row.reason}
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="truncate text-ui-base font-medium text-foreground">{row.name}</span>
                <Badge variant={row.approved ? "secondary" : "outline"}>
                  {PROJECT_MCP_ROW_STATUS[row.approved ? "approved" : (row.reason ?? "needs_approval")]}
                </Badge>
              </div>
              <p className="break-all font-mono text-ui-sm text-foreground-subtle">{row.launch}</p>
              {row.envNames.length > 0 ? (
                <p className="text-ui-sm text-foreground-subtle">Environment: {row.envNames.join(", ")}</p>
              ) : null}
              {row.cwd ? (
                <p className="break-all text-ui-sm text-foreground-subtle">Folder: {row.cwd}</p>
              ) : null}
              {row.sandbox ? (
                <p className="break-all text-ui-sm text-foreground-subtle">Sandbox: {row.sandbox}</p>
              ) : null}
              {row.headerNames.length > 0 ? (
                <p className="text-ui-sm text-foreground-subtle">Headers: {row.headerNames.join(", ")}</p>
              ) : null}
            </div>
            {row.approved ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void update({ revoke: [row.name] })}
              >
                Revoke
              </Button>
            ) : null}
          </div>
        )}
      />
      {pending.length > 0 ? (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          data-testid="mcp-project-approve"
          onClick={() => void update({ approve: pending })}
        >
          {pending.length === 1 ? "Approve and start this server" : `Approve and start ${pending.length} servers`}
        </Button>
      ) : null}
    </section>
  );
}
