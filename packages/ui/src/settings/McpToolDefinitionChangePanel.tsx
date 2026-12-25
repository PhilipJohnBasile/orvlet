import { useState } from "react";
import type { IMcpSyncService } from "@orvlet/services";
import type { OrvletMcpInspectResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";

export type ApproveToolDefinitionService = Pick<IMcpSyncService, "approveWorkspaceMcpToolDefinition">;

const FIELD_LABELS: Record<"description" | "title" | "inputSchema", string> = {
  description: "description",
  title: "title",
  inputSchema: "input schema",
};

/**
 * A tool whose description, title or input schema differs from what Orvlet recorded in an earlier
 * session (specs/mcp-tool-definition-changes.md): it is held, not offered to the model, until the
 * user re-approves exactly this new definition. Shows which parts changed and both hashes; the new
 * definition's text is the description and schema shown below this panel.
 */
export function ToolDefinitionChangePanel({
  tool,
  workspacePath,
  workspaceIdentity,
  serverName,
  service,
  onChanged,
}: {
  tool: OrvletMcpInspectResult["tools"][number];
  workspacePath: string;
  workspaceIdentity?: string;
  serverName: string;
  service: ApproveToolDefinitionService;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const change = tool.definitionChange;
  if (!change) return null;
  const approve = service.approveWorkspaceMcpToolDefinition;
  const run = async () => {
    if (!approve) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await approve({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        serverName,
        toolName: tool.name,
        definitionHash: change.currentHash,
      });
      if (!result.approved) {
        setFailure("The server changed this tool again. Review the new definition and try again.");
        onChanged();
      } else {
        onChanged();
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3"
      data-testid={`mcp-inspector-definition-change-${tool.name}`}
      role="group"
      aria-label={`${tool.name}: definition changed`}
    >
      <p className="text-ui-base font-medium text-foreground">
        Definition changed since you last used this server: held, not offered to the model
      </p>
      <p className="text-ui-sm text-foreground-subtle">
        Changed: {change.fields.map((field) => FIELD_LABELS[field]).join(", ")}. Read the description and schema below
        before approving.
      </p>
      <p className="font-mono text-ui-sm text-foreground-subtle">
        Before {change.previousHash.slice(0, 16)} → now {change.currentHash.slice(0, 16)}
      </p>
      {approve ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void run()}>
          Approve this definition
        </Button>
      ) : (
        <p className="text-ui-sm text-foreground-subtle">Approving is unavailable in this runtime.</p>
      )}
      {failure ? (
        <p className="text-ui-sm text-destructive" role="alert">
          {failure}
        </p>
      ) : null}
    </div>
  );
}
