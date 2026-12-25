// Row 2595 (specs/design-canvas.md, "Drafts"): designs that start outside the project, each with Save to project.
import { useState } from "react";
import { SaveIcon } from "lucide-react";
import type { ArtifactSummary } from "@orvlet/services";
import { isDesignDraftPath } from "@orvlet/shared/design-canvas";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { projectRelativePath } from "./designCanvasModel.js";

export function DesignDraftsBar({
  tab,
  artifacts,
  onSaved,
}: {
  tab: ArtifactSidePaneTab;
  artifacts: ArtifactSummary[];
  onSaved: () => void;
}) {
  const services = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const [busy, setBusy] = useState(false);
  const drafts = artifacts.filter((artifact) => isDesignDraftPath(artifact.path));
  if (drafts.length === 0) return null;
  const save = async (artifact: ArtifactSummary) => {
    const artifactService = services.artifactService;
    if (!artifactService?.saveDesignDraft) {
      toast("This workspace's host cannot save drafts yet.", { variant: "warning" });
      return;
    }
    setBusy(true);
    try {
      const saved = await artifactService.saveDesignDraft({
        taskId: tab.taskId,
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        path: artifact.path,
      });
      toast(`Saved ${projectRelativePath(tab.workspacePath, saved.path)}. The draft is kept.`);
      onSaved();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-2 py-1" data-testid="design-drafts">
      <span className="text-ui-xs text-foreground-subtle">Drafts, kept outside the project until saved:</span>
      {drafts.map((artifact) => (
        <span key={artifact.artifactId} className="flex items-center gap-1" data-testid="design-draft">
          <span className="font-mono text-ui-xs">{artifact.title}</span>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void save(artifact)} data-testid="design-draft-save">
            <SaveIcon className="size-3.5" /> Save to project
          </Button>
        </span>
      ))}
    </div>
  );
}
