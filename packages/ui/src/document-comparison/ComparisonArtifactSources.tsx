import { readDocumentComparisonSources } from "@orvlet/shared/document-comparison";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { useSourceFileOpener } from "@/artifacts/SourceFileOpenerContext.js";
import { Button } from "@/components/ui/button.js";
import { comparisonSourceTarget } from "./documentComparisonSource.js";
export function ComparisonArtifactSources({ content, tab }: { content: string; tab: Pick<ArtifactSidePaneTab, "taskId" | "workspacePath" | "workspaceIdentity" | "remoteSessionId"> }) {
  const opener = useSourceFileOpener();
  const provenance = readDocumentComparisonSources(content);
  if (!provenance || provenance.workspacePath !== tab.workspacePath ||
      (provenance.workspaceIdentity?.trim() || provenance.workspacePath) !== (tab.workspaceIdentity?.trim() || tab.workspacePath)) return null;
  return <nav aria-label="Comparison sources" className="flex flex-wrap gap-2 border-b border-border p-2">
    {provenance.filePaths.map(path => {
      const source = comparisonSourceTarget({ filePath: path, status: "done", values: [] },
        [{ name: path, path, relativePath: path, type: "file" }],
        { workspacePath: tab.workspacePath, workspaceIdentity: tab.workspaceIdentity, remoteSessionId: tab.remoteSessionId });
      if (!source) return null;
      return <Button key={path} type="button" variant="link" className="h-auto p-0 font-mono text-ui-sm"
        aria-label={`Open source ${path}`} disabled={!opener?.canOpen(source, tab.taskId)}
        onClick={() => opener?.open(source, tab.taskId)}>{path}</Button>;
    })}
  </nav>;
}
