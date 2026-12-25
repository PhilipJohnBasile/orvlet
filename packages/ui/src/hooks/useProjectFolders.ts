import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectFoldersView } from "@orvlet/shared/project-folders";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/** Window event sent after this window changed a project's folders. */
export const PROJECT_FOLDERS_CHANGED_EVENT = "orvlet:project-folders-changed";

export interface ProjectFoldersTargetInput {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  /** A "No project" conversation workspace has no project folders. */
  workspacePurpose?: string;
}

export interface ProjectFoldersState {
  view: ProjectFoldersView | null;
  /** The host that runs this project's agent does not offer project folders (an older host). */
  unavailable: boolean;
  loading: boolean;
  error: string | null;
  save: (folders: string[]) => Promise<boolean>;
}

/**
 * The additional folders of a project, read and written on the host that runs its agent
 * (specs/multi-folder-projects.md) through the workspace-scoped system service. A remote project's
 * folders are therefore paths on that remote host.
 */
export function useProjectFolders(target: ProjectFoldersTargetInput): ProjectFoldersState {
  const workspacePath =
    target.workspacePurpose === "conversation" ? undefined : target.workspacePath?.trim() || undefined;
  const workspaceIdentity = target.workspaceIdentity?.trim() || undefined;
  const resolution = useWorkspaceServicesResolution(workspacePath ?? null, undefined, workspaceIdentity ?? null);
  const systemService = resolution.services.systemService;
  const unavailable =
    typeof systemService.getProjectFolders !== "function" || typeof systemService.setProjectFolders !== "function";
  const [view, setView] = useState<ProjectFoldersView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const versionRef = useRef(0);

  const request = useCallback(
    () => ({
      ...(workspacePath ? { workspacePath } : {}),
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    }),
    [workspaceIdentity, workspacePath],
  );

  const refresh = useCallback(async () => {
    if (!resolution.rpcReady || !workspacePath || typeof systemService.getProjectFolders !== "function") {
      setView(null);
      setLoading(false);
      return;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    try {
      const next = await systemService.getProjectFolders(request());
      if (versionRef.current !== version) return;
      setView(next);
      setError(null);
    } catch (cause) {
      if (versionRef.current !== version) return;
      logger.warn("[project-folders] reading failed", { error: cause instanceof Error ? cause.message : String(cause) });
      setError("Could not read the project's folders.");
    } finally {
      if (versionRef.current === version) setLoading(false);
    }
  }, [request, resolution.rpcReady, systemService, workspacePath]);

  useEffect(() => {
    void refresh();
    const onChanged = () => void refresh();
    window.addEventListener(PROJECT_FOLDERS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(PROJECT_FOLDERS_CHANGED_EVENT, onChanged);
  }, [refresh]);

  const save = useCallback(
    async (folders: string[]) => {
      if (!workspacePath || typeof systemService.setProjectFolders !== "function") return false;
      try {
        const next = await systemService.setProjectFolders({ ...request(), workspacePath, folders });
        versionRef.current += 1;
        setView(next);
        setError(null);
        window.dispatchEvent(new Event(PROJECT_FOLDERS_CHANGED_EVENT));
        return true;
      } catch (cause) {
        const message = cause instanceof Error && cause.message ? cause.message : "The folders could not be saved.";
        // The message names folder paths; only the fact is logged.
        logger.warn("[project-folders] saving failed");
        setError(message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, ""));
        return false;
      }
    },
    [request, systemService, workspacePath],
  );

  return { view, unavailable, loading, error, save };
}
