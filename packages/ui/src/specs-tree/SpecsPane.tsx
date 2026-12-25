// Specs tab of the side pane (specs/spec-graph.md): resolves the workspace's service, reads the graph
// through useSpecGraph and draws it with SpecsTreeView.
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { SpecsTreeView } from "./SpecsTreeView.js";
import { useSpecGraph } from "./useSpecGraph.js";

export function SpecsPane({
  workspacePath,
  workspaceIdentity,
  workspaceRemoteSessionId,
  onOpenFile,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  onOpenFile(path: string): void;
}) {
  const resolution = useWorkspaceServicesResolution(workspacePath, workspaceRemoteSessionId, workspaceIdentity);
  const remote = resolution.isRemoteTarget || Boolean(workspaceRemoteSessionId);
  const service = remote ? null : (resolution.services.specGraphService ?? null);
  const { state, reload } = useSpecGraph(service, remote ? null : { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
  return <SpecsTreeView state={state} remote={remote} unsupported={!remote && !service} onReload={reload} onOpenFile={onOpenFile} />;
}
