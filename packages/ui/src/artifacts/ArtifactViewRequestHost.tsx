import { useEffect, useState } from "react";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { useArtifactOpener } from "./ArtifactOpenerContext.js";
import {
  ARTIFACT_VIEW_REQUEST_TTL_MS,
  OPEN_ARTIFACT_VIEW_EVENT,
  artifactViewRequestMatches,
  readArtifactViewRequest,
  type ArtifactViewRequest,
} from "./artifactViewRequests.js";

/**
 * Opens the artifact tab an `open-artifact` link names, on its view, once its task is the open one
 * (specs/artifacts.md, "Views and links"). Renders nothing.
 */
export function ArtifactViewRequestHost() {
  const opener = useArtifactOpener();
  const services = useWorkspaceServices(opener?.workspacePath ?? "", opener?.remoteSessionId, opener?.workspaceIdentity);
  const artifactService = services.artifactService;
  const [pending, setPending] = useState<{ request: ArtifactViewRequest; expiresAt: number } | null>(null);
  useEffect(() => {
    const onRequest = (event: Event) => {
      const request = readArtifactViewRequest(event);
      if (request) setPending({ request, expiresAt: Date.now() + ARTIFACT_VIEW_REQUEST_TTL_MS });
    };
    window.addEventListener(OPEN_ARTIFACT_VIEW_EVENT, onRequest);
    return () => window.removeEventListener(OPEN_ARTIFACT_VIEW_EVENT, onRequest);
  }, []);
  useEffect(() => {
    if (!pending) return;
    const remaining = pending.expiresAt - Date.now();
    if (remaining <= 0) {
      setPending(null);
      return;
    }
    const timer = setTimeout(() => setPending(null), remaining);
    if (!opener?.available || !artifactService || !artifactViewRequestMatches(pending.request, opener)) return () => clearTimeout(timer);
    let cancelled = false;
    void artifactService
      .listArtifacts({ taskId: pending.request.taskId })
      .then((artifacts) => {
        if (cancelled) return;
        const artifact = artifacts.find((entry) => entry.artifactId === pending.request.artifactId);
        setPending(null);
        if (!artifact) {
          toast("That artifact is no longer in this task.");
          return;
        }
        opener.open(
          { kind: "file", path: artifact.path, title: artifact.title, ...(pending.request.anchor ? { anchor: pending.request.anchor } : {}) },
          { taskId: pending.request.taskId },
        );
      })
      .catch((error: unknown) => {
        logger.warn("[artifact-link] could not list artifacts", { error: String(error) });
        if (!cancelled) setPending(null);
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [artifactService, opener, pending]);
  return null;
}
