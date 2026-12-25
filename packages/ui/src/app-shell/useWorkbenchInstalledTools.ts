import { useEffect, useMemo, useState } from "react";
import { useServices } from "@/hooks/useServices.js";
import { addPluginSurfacesChangedListener } from "@/plugin-surfaces/pluginSurfaceLifecycle.js";
import { workbenchInstalledTools, type WorkbenchInstalledTool } from "./workbenchToolsLandingModel.js";

export interface WorkbenchInstalledToolsState {
  status: "loading" | "ready" | "error" | "unavailable";
  entries: WorkbenchInstalledTool[];
  incomplete?: boolean;
}

/** Read the existing Host's installed metadata without connecting or calling an integration. */
export function useWorkbenchInstalledTools(
  workspacePath: string,
  workspaceIdentity?: string,
  remoteSessionId?: string,
): WorkbenchInstalledToolsState {
  const { pluginManagementService } = useServices();
  const [revision, setRevision] = useState(0);
  const scope = useMemo(() => ({}), [workspacePath, workspaceIdentity, remoteSessionId, pluginManagementService, revision]);
  const [result, setResult] = useState<{ scope: object; value: WorkbenchInstalledToolsState } | null>(null);
  useEffect(() => addPluginSurfacesChangedListener(() => setRevision((value) => value + 1)), []);
  useEffect(() => {
    if (!workspacePath || !pluginManagementService?.listPlugins) return;
    let cancelled = false;
    void Promise.resolve().then(() => pluginManagementService.listPlugins({
      workspacePath,
      ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    })).then((reply) => {
      if (!cancelled) setResult({ scope, value: {
        status: "ready",
        entries: workbenchInstalledTools(reply),
        incomplete: reply.diagnostics.some((item) => item.severity === "error"),
      } });
    }).catch(() => {
      if (!cancelled) setResult({ scope, value: { status: "error", entries: [] } });
    });
    return () => { cancelled = true; };
  }, [scope, pluginManagementService, workspacePath, workspaceIdentity, remoteSessionId]);
  if (!workspacePath || !pluginManagementService?.listPlugins) return { status: "unavailable", entries: [] };
  return result?.scope === scope ? result.value : { status: "loading", entries: [] };
}
