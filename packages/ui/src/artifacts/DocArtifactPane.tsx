// The doc artifact side-pane tab (specs/doc-artifact.md, "Entry points"): binds the existing
// DocArtifactView to the tab's task and file services. The pane owns no file or message path of its own.
import { DocArtifactView } from "@/doc-artifact/DocArtifactView.js";
import { useDocArtifact } from "@/doc-artifact/useDocArtifact.js";
import type { ArtifactSidePaneTab, DocArtifactTarget } from "./artifactSidePaneTab.js";

export function DocArtifactPane({ tab, target }: { tab: ArtifactSidePaneTab; target: DocArtifactTarget }) {
  const controller = useDocArtifact({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    path: target.path,
  });
  if (!controller) return <p role="status" className="p-4 text-ui-sm text-muted-foreground">Opening the document…</p>;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="doc-artifact-pane" data-path={target.path} data-quick-quote-surface="artifacts">
      <div className="border-b border-border px-3 py-1.5 text-ui-xs text-muted-foreground">{target.path}</div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        <DocArtifactView controller={controller} />
      </div>
    </div>
  );
}
