import { useEffect, useState } from "react";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { useHtmlWidgetScope } from "./HtmlWidgetBlock.js";

// A project image for an answer card, read by the Local Host (specs/linked-places.md, "Images").
// `null` means unavailable (missing, not an image, remote project or no Host); undefined is loading.

export function useProjectImage(path: string | undefined): string | null | undefined {
  const scope = useHtmlWidgetScope();
  const service = useOptionalBaseWorkspaceServices()?.learningService ?? null;
  const [state, setState] = useState<{ path: string; url: string | null } | null>(null);
  const local =
    Boolean(scope?.workspacePath) &&
    isLocalAuthoringTarget({ workspaceIdentity: scope?.workspaceIdentity, remoteSessionId: scope?.workspaceRemoteSessionId ?? null });
  useEffect(() => {
    if (!path || !service || !local || !scope?.workspacePath) return;
    let live = true;
    service
      .readProjectImage({ workspacePath: scope.workspacePath, ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}), path })
      .then((result) => {
        if (live) setState({ path, url: result.dataUrl });
      })
      .catch(() => {
        if (live) setState({ path, url: null });
      });
    return () => {
      live = false;
    };
  }, [path, service, local, scope?.workspacePath, scope?.workspaceIdentity]);
  if (!path) return null;
  if (!service || !local) return null;
  return state?.path === path ? state.url : undefined;
}
