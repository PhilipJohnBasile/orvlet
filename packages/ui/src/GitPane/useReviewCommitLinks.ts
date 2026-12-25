// Active-workspace commit-link admission. The Host owns Git; the pane owns selection.
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { IGitService } from "@orvlet/services";
import { parseReviewCommitLink } from "@orvlet/shared";
import { registerReviewCommitLinkHandler, routeReviewCommitLink } from "./reviewCommitLinks.js";

export interface ReviewCommitCommand {
  workspaceKey: string;
  repositoryPath: string;
  remoteSessionId?: string;
  commit: string;
  requestId: number;
}

export function useReviewCommitLinks(input: {
  workspacePath: string;
  repositoryPath?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rpcReady: boolean;
  gitService: IGitService;
  openCommit: () => void;
}) {
  const { workspacePath, repositoryPath = workspacePath, workspaceIdentity, remoteSessionId, rpcReady, gitService, openCommit } = input;
  const sequence = useRef(0);
  const [command, setCommand] = useState<ReviewCommitCommand | null>(null);
  useLayoutEffect(() => {
    let live = true;
    sequence.current += 1;
    setCommand(null);
    if (!workspacePath || !rpcReady) return;
    const workspaceKey = workspaceIdentity?.trim() || workspacePath;
    const dispose = registerReviewCommitLinkHandler(async (request) => {
      if (!live || (request.workspaceIdentity?.trim() || request.workspacePath) !== workspaceKey ||
          request.workspaceRemoteSessionId !== remoteSessionId) return { handled: false };
      // This permissive parse identifies self-hosted candidates without contacting the Host.
      if (!parseReviewCommitLink(request.url, { knownHost: true })) return { handled: false };
      const requestId = ++sequence.current;
      const current = () => live && sequence.current === requestId;
      let knownHost = false;
      if (!parseReviewCommitLink(request.url)) {
        try {
          const host = new URL(request.url).host.toLowerCase();
          const origins = await gitService.getRemoteOrigins({ workspacePath: repositoryPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
          if (!current()) return { handled: true };
          knownHost = origins.origins.some((origin) => origin.origin.toLowerCase().split("/")[0] === host);
        } catch {
          if (!current()) return { handled: true };
        }
      }
      const route = await routeReviewCommitLink({
        url: request.url,
        knownHost,
        resolveCommit: (commit) => gitService.resolveReviewCommit({ workspacePath: repositoryPath, ...(workspaceIdentity ? { workspaceIdentity } : {}), commit }),
      });
      if (!current()) return { handled: true };
      if (route.kind === "diff") {
        setCommand({ workspaceKey, repositoryPath, ...(remoteSessionId ? { remoteSessionId } : {}), commit: route.sha, requestId });
        openCommit();
        return { handled: true };
      }
      return route.kind === "pull-request" ? { handled: false, redirectUrl: route.url } : { handled: false };
    });
    return () => { live = false; sequence.current += 1; dispose(); };
  }, [workspacePath, repositoryPath, workspaceIdentity, remoteSessionId, rpcReady, gitService, openCommit]);
  const consume = useCallback((requestId: number) => {
    setCommand((current) => current?.requestId === requestId ? null : current);
  }, []);
  return { command, consume };
}
