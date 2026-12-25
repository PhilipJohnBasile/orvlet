// Shared artifacts, the window's side (specs/remote-control-shared-artifacts-row1364.md). Main relays
// a read or a suggested change only after checking the device's share; this window checks again
// against the artifact store of the project's own host (reached through the project's workspace
// services, so a remote project is read on its remote host) and answers with exactly the shared
// version's entry text. A suggestion is shown to the owner, and nothing is written until they press
// Apply; Apply refuses a version that changed on this Mac.
import { useEffect, useRef, useState } from "react";
import {
  REMOTE_ARTIFACT_MAX_TEXT_BYTES,
  type RemoteControlArtifactRequest,
  type RemoteControlArtifactResult,
} from "@orvlet/shared";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { projectMatchesStartTarget } from "@/remote-control/remoteControlStart.js";

export type ArtifactOutcome = Omit<RemoteControlArtifactResult, "requestId">;

type Services = ReturnType<typeof useWorkspaceServices>;

/** Decodes a version's entry file; null when it is missing or too large. Pure. */
export function entryTextOf(content: { entry: string; files: Array<{ path: string; dataBase64: string }> }): string | null {
  const file = content.files.find((candidate) => candidate.path === content.entry);
  if (!file) return null;
  const bytes = Uint8Array.from(atob(file.dataBase64), (character) => character.charCodeAt(0));
  if (bytes.byteLength > REMOTE_ARTIFACT_MAX_TEXT_BYTES) return null;
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/** Reads exactly the shared version; any mismatch is refused. */
async function readSharedVersion(services: Services, scope: RemoteControlArtifactRequest["scope"]): Promise<{ text: string; path: string } | ArtifactOutcome> {
  const artifactService = services.artifactService;
  if (!artifactService) return { outcome: "failed", message: "Artifacts are not available for this project on your Mac." };
  const artifacts = await artifactService.listArtifacts({ taskId: scope.taskId });
  const artifact = artifacts.find((candidate) => candidate.artifactId === scope.artifactId);
  if (!artifact) return { outcome: "failed", message: "This artifact is not open on your Mac." };
  const content = await artifactService.readVersion({ taskId: scope.taskId, artifactId: scope.artifactId, versionHash: scope.versionHash });
  if (content.artifactId !== scope.artifactId || content.versionHash !== scope.versionHash) {
    return { outcome: "refused", message: "That version is not this artifact's." };
  }
  const text = entryTextOf(content);
  if (text === null) return { outcome: "refused", message: "This artifact is too large to share." };
  return { text, path: artifact.path };
}

function ArtifactReadWorker({ request, services, onDone }: { request: Extract<RemoteControlArtifactRequest, { kind: "read" }>; services: Services; onDone: (result: ArtifactOutcome) => void }) {
  const latest = useRef(onDone);
  latest.current = onDone;
  useEffect(() => {
    void readSharedVersion(services, request.scope)
      .then((read) => latest.current("path" in read ? { outcome: "done", text: read.text } : read))
      .catch((error: unknown) => {
        logger.warn("[remote-control] shared artifact read failed", { error: String(error) });
        latest.current({ outcome: "failed", message: "Your Mac could not read the artifact." });
      });
  }, [request, services]);
  return null;
}

/** The owner's review of a suggested change. Nothing is written before Apply. */
function ArtifactSuggestionReview({
  request,
  project,
  services,
  onDone,
}: {
  request: Extract<RemoteControlArtifactRequest, { kind: "suggest" }>;
  project: AgentManagerProjectInput;
  services: Services;
  onDone: (result: ArtifactOutcome) => void;
}) {
  const [current, setCurrent] = useState<{ text: string; path: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef(onDone);
  latest.current = onDone;

  useEffect(() => {
    void readSharedVersion(services, request.scope).then(
      (read) => {
        if ("path" in read) setCurrent(read);
        else setProblem(read.message ?? "The shared version could not be read.");
      },
      () => setProblem("The shared version could not be read."),
    );
  }, [request, services]);

  const apply = async () => {
    if (!current) return;
    const artifactService = services.artifactService;
    const fileService = services.fileService;
    if (!artifactService || !fileService) {
      latest.current({ outcome: "failed", message: "Your Mac could not change the artifact." });
      return;
    }
    setBusy(true);
    try {
      // The file may have changed on this Mac since the shared version: capture what is there now.
      const now = await artifactService.captureVersion({ taskId: request.scope.taskId, path: current.path });
      if (now.version.hash !== request.scope.versionHash) {
        latest.current({ outcome: "stale", message: "The artifact changed on your Mac after this version was shared." });
        return;
      }
      const read = await fileService.readWorkspaceTextFile({ workspaceRoot: project.workspacePath, path: current.path });
      if (read.status !== "ok") {
        latest.current({ outcome: "failed", message: "The artifact's file could not be read." });
        return;
      }
      const written = await fileService.writeWorkspaceTextFile({
        workspaceRoot: project.workspacePath,
        path: current.path,
        content: request.text,
        expectedSha256: read.version.sha256,
      });
      if (written.status === "conflict") {
        latest.current({ outcome: "stale", message: "The artifact changed on your Mac while you reviewed the suggestion." });
        return;
      }
      if (written.status !== "saved") {
        latest.current({ outcome: "refused", message: written.message.slice(0, 300) });
        return;
      }
      const captured = await artifactService.captureVersion({ taskId: request.scope.taskId, path: current.path });
      latest.current({ outcome: "applied", versionHash: captured.version.hash });
    } catch (error) {
      logger.warn("[remote-control] applying a suggested change failed", { error: String(error) });
      latest.current({ outcome: "failed", message: "Your Mac could not change the artifact." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (!open && !busy ? latest.current({ outcome: "discarded" }) : undefined)}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto" data-testid="remote-artifact-suggestion">
        <DialogHeader>
          <DialogTitle>Suggested change</DialogTitle>
          <DialogDescription>
            {request.device.name} suggests a change to “{request.title}”. Nothing changes on this Mac until you apply it.
          </DialogDescription>
        </DialogHeader>
        {problem ? <p role="alert" className="text-ui-sm text-destructive">{problem}</p> : null}
        <div className="grid gap-3 md:grid-cols-2">
          <section aria-label="Current version" className="min-w-0">
            <h3 className="mb-1 text-ui-sm font-medium">Current version</h3>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-surface p-2 font-mono text-ui-xs" data-testid="remote-artifact-suggestion-current">
              {current?.text ?? ""}
            </pre>
          </section>
          <section aria-label="Suggested version" className="min-w-0">
            <h3 className="mb-1 text-ui-sm font-medium">Suggested version</h3>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-surface p-2 font-mono text-ui-xs" data-testid="remote-artifact-suggestion-text">
              {request.text}
            </pre>
          </section>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} data-testid="remote-artifact-suggestion-discard" onClick={() => latest.current({ outcome: "discarded" })}>
            Discard
          </Button>
          <Button type="button" disabled={busy || !current} data-testid="remote-artifact-suggestion-apply" onClick={() => void apply()}>
            Apply
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ArtifactRequestWorker({ request, project, onDone }: { request: RemoteControlArtifactRequest; project: AgentManagerProjectInput; onDone: (result: ArtifactOutcome) => void }) {
  const services = useWorkspaceServices(project.workspacePath, project.endpointKey ?? null, project.workspaceIdentity ?? null);
  return request.kind === "read" ? (
    <ArtifactReadWorker request={request} services={services} onDone={onDone} />
  ) : (
    <ArtifactSuggestionReview request={request} project={project} services={services} onDone={onDone} />
  );
}

/** One worker per relayed request, in the project that has the artifact; others are answered at once. */
export function RemoteArtifactRequests({
  requests,
  projects,
  onDone,
}: {
  requests: readonly RemoteControlArtifactRequest[];
  projects: readonly AgentManagerProjectInput[];
  onDone: (request: RemoteControlArtifactRequest, result: ArtifactOutcome) => void;
}) {
  const projectOf = (request: RemoteControlArtifactRequest) =>
    projects.find((project) => projectMatchesStartTarget(project, { workspace: request.scope.workspace, remote: request.scope.remote }));
  useEffect(() => {
    for (const request of requests) {
      if (!projectOf(request)) onDone(request, { outcome: "failed", message: "This artifact is not open on your Mac." });
    }
  });
  return (
    <>
      {requests.map((request) => {
        const project = projectOf(request);
        return project ? (
          <ArtifactRequestWorker key={request.requestId} request={request} project={project} onDone={(result) => onDone(request, result)} />
        ) : null;
      })}
    </>
  );
}
