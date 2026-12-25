import { useEffect, useState } from "react";
import type { ArtifactSummary, IArtifactService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { ArtifactSidePaneTab, FileArtifactTarget } from "./artifactSidePaneTab.js";
import { sideBySideCandidates } from "./sideBySideLayout.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

type ComparisonService = Pick<IArtifactService, "listArtifacts" | "readThumbnail">;

function Thumbnail({ candidate, service, taskId }: { candidate: ArtifactSummary; service: ComparisonService; taskId: string }) {
  const [preview, setPreview] = useState<{ png: string | null; failed?: boolean }>();
  useEffect(() => {
    if (!candidate.hasThumbnail) return;
    let current = true;
    void service.readThumbnail({ taskId, artifactId: candidate.artifactId }).then(
      ({ pngBase64 }) => { if (current) setPreview({ png: pngBase64 }); },
      () => { if (current) setPreview({ png: null, failed: true }); },
    );
    return () => { current = false; };
  }, [service, taskId, candidate.artifactId, candidate.hasThumbnail]);

  if (!candidate.hasThumbnail || (preview && !preview.png)) {
    return <p className="text-ui-sm text-foreground-subtle">{preview?.failed ? "The saved thumbnail could not be read." : "No saved thumbnail for this artifact."}</p>;
  }
  if (!preview) return <p role="status" className="text-ui-sm text-foreground-subtle">Loading thumbnail…</p>;
  return (
    <img
      alt={`Saved preview of ${candidate.title}`}
      className="max-h-60 max-w-full rounded-md border border-[var(--color-card-border)] object-contain"
      src={`data:image/png;base64,${preview.png}`}
    />
  );
}

export function ArtifactComparisonChoices({ service, taskId, currentPath, onPick }: {
  service: ComparisonService;
  taskId: string;
  currentPath: string;
  onPick: (target: FileArtifactTarget) => void;
}) {
  const [candidates, setCandidates] = useState<ArtifactSummary[]>();
  const [candidateId, setCandidateId] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    void service.listArtifacts({ taskId }).then(
      (items) => { if (current) setCandidates(sideBySideCandidates(items, currentPath)); },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [service, taskId, currentPath, attempt]);

  const picked = candidates?.find((artifact) => artifact.artifactId === candidateId);
  if (failed) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-ui-sm text-destructive">Could not list the artifacts for this task.</p>
        <Button type="button" size="sm" variant="outline" onClick={() => {
          setFailed(false);
          setAttempt((value) => value + 1);
        }}>Try again</Button>
      </div>
    );
  }
  if (!candidates) return <p role="status" className="text-ui-sm text-foreground-subtle">Loading artifacts…</p>;
  if (!candidates.length) return <p className="text-ui-sm text-foreground-subtle">No other artifacts in this task.</p>;
  return (
    <div className="space-y-3">
      <label className="flex flex-col gap-1 text-ui-sm">
        Artifact
        <Select value={toSelectValue(candidateId)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setCandidateId(nextValue); }}>
<SelectTrigger size="sm" className="h-7 w-full text-ui-sm">
<SelectValue />
</SelectTrigger>
<SelectContent>
          <SelectItem value={SELECT_EMPTY_VALUE}>Choose an artifact</SelectItem>
          {candidates.map((item) => <SelectItem value={item.artifactId} key={item.artifactId}>{item.starred ? "★ " : ""}{item.title}</SelectItem>)}
        </SelectContent>
</Select>
      </label>
      {picked ? <Thumbnail key={picked.artifactId} candidate={picked} service={service} taskId={taskId} /> : null}
      <DialogFooter>
        <Button type="button" size="sm" disabled={!picked} onClick={() => {
          if (picked) onPick({ kind: "file", path: picked.path, title: picked.title });
        }}>Open side by side</Button>
      </DialogFooter>
    </div>
  );
}

export function ArtifactSideBySidePicker({ tab, currentPath, onPick }: {
  tab: ArtifactSidePaneTab;
  currentPath: string;
  onPick: (target: FileArtifactTarget) => void;
}) {
  const { artifactService } = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const [open, setOpen] = useState(false);
  if (!artifactService) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" data-testid="artifact-side-by-side-picker">Show side by side…</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Show side by side</DialogTitle>
          <DialogDescription>Choose another artifact from this task.</DialogDescription>
        </DialogHeader>
        {open ? <ArtifactComparisonChoices service={artifactService} taskId={tab.taskId} currentPath={currentPath} onPick={(target) => {
          setOpen(false);
          onPick(target);
        }} /> : null}
      </DialogContent>
    </Dialog>
  );
}
