// Plugin color themes in Settings → Appearance → Color theme (specs/plugin-sources.md,
// "Plugin color themes"): the enabled plugins' themes of the active local project. Showing the
// panel requests nothing new on its own beyond this list; a failed list is logged and leaves the
// panel empty.
import { useEffect, useState } from "react";
import type { UserColorTheme } from "@orvlet/shared/color-themes";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface PluginTheme {
  pluginId: string;
  pluginName: string;
  file: string;
  theme?: UserColorTheme;
  error?: string;
}

/** Themes of the enabled plugins of the active local project (specs/plugin-sources.md, "Plugin color themes"). */
export function usePluginThemes(workspace: { workspacePath: string; workspaceIdentity?: string } | null): PluginTheme[] {
  const service = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  const [themes, setThemes] = useState<PluginTheme[]>([]);
  const key = workspace ? `${workspace.workspaceIdentity?.trim() || workspace.workspacePath}` : "";
  useEffect(() => {
    setThemes([]);
    const list = service?.listPluginThemes?.bind(service);
    if (!list || !workspace) return;
    let active = true;
    void list({ workspacePath: workspace.workspacePath, ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}) })
      .then((result) => {
        if (active) setThemes(result.themes);
      })
      .catch((error: unknown) => logger.warn("[appearance] could not list plugin themes", error));
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, key]);
  return themes;
}
