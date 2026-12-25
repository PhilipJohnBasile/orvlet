// Owns the Git workbench dialog opened by `orvlet git` and the command palette (specs/git-cli-open.md,
// specs/git-tags.md). Mounted once per main window; renders nothing until a request arrives. A new
// request replaces the open view.
import { useEffect, useState } from "react";
import { GitGraphDialog } from "@/git-graph/GitGraphDialog.js";
import { addGitWorkbenchListener, type GitWorkbenchRequest } from "@/git-graph/gitWorkbenchRequests.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

export function GitWorkbenchHost() {
  const [request, setRequest] = useState<{ sequence: number; value: GitWorkbenchRequest } | null>(null);
  // A request for a folder on this Mac always runs on the Local Host, even while a remote tab is active.
  const baseServices = useOptionalBaseWorkspaceServices();

  useEffect(
    () =>
      addGitWorkbenchListener((value) =>
        setRequest((current) => ({ sequence: (current?.sequence ?? 0) + 1, value })),
      ),
    [],
  );

  if (!request) return null;
  const { value } = request;
  const dialog = (
    <GitGraphDialog
      key={request.sequence}
      open
      workspacePath={value.workspacePath}
      {...(value.workspaceIdentity ? { workspaceIdentity: value.workspaceIdentity } : {})}
      createTagAtHead={value.view.kind === "create-tag-at-head"}
      initialView={value.view}
      onOpenChange={(open) => {
        if (!open) setRequest(null);
      }}
    />
  );
  return value.localHost && baseServices ? <ServiceProvider services={baseServices}>{dialog}</ServiceProvider> : dialog;
}
