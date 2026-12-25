// `/panel <plugin>:<id>` (specs/plugin-surfaces.md): opens a plugin panel as a side-pane tab of the
// open task. A desktop app command; nothing is sent to a model.
import { useCallback, useMemo } from "react";
import type { PluginSurfaceEntry } from "@orvlet/shared/plugin-surfaces";
import { toast } from "@/components/ui/toast.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { pluginSurfaceWorkspace, usePluginSurfaces } from "./usePluginSurfaces.js";

const PANEL_RE = /^\/panel(?:\s+(\S+))?\s*$/i;

/** The command argument of a panel: the plugin name (before `@`) and the panel id. */
export function pluginPanelCommandArgument(surface: PluginSurfaceEntry): string {
  return `${surface.pluginId.split("@")[0] ?? surface.pluginId}:${surface.id}`;
}

export function pluginPanels(surfaces: readonly PluginSurfaceEntry[]): PluginSurfaceEntry[] {
  return surfaces.filter((surface) => surface.kind === "panel" && !surface.error);
}

export function usePluginPanelCommands(input: {
  sessionId: string | null;
  cliSlashCommandNames: ReadonlySet<string>;
}): {
  appCommands: AppSlashCommand[];
  handleCommandText: (text: string, attachments: number) => "sent" | "blocked" | null;
} {
  const { sessionId, cliSlashCommandNames } = input;
  const opener = useArtifactOpener();
  const surfaces = usePluginSurfaces(
    // Row 2842: /panel only acts inside a session, so a pane without one lists nothing and starts no plugin agent.
    sessionId ? pluginSurfaceWorkspace(opener) : null,
  );
  const panels = useMemo(() => pluginPanels(surfaces), [surfaces]);

  const open = useCallback(
    (panel: PluginSurfaceEntry) => {
      if (!sessionId) return;
      opener?.open(
        {
          kind: "plugin-surface",
          pluginId: panel.pluginId,
          pluginName: panel.pluginName,
          surfaceKind: "panel",
          surfaceId: panel.id,
          title: panel.title,
        },
        { taskId: sessionId },
      );
    },
    [opener, sessionId],
  );

  const handleCommandText = useCallback(
    (text: string, attachments: number): "sent" | "blocked" | null => {
      const match = PANEL_RE.exec(text.trim());
      if (!match || !sessionId || cliSlashCommandNames.has("panel") || !opener?.available) return null;
      if (attachments > 0) {
        toast("/panel does not take attachments.");
        return "blocked";
      }
      const wanted = match[1]?.toLowerCase();
      const panel = panels.find((entry) => pluginPanelCommandArgument(entry).toLowerCase() === wanted);
      if (!panel) {
        toast(
          panels.length === 0
            ? "No enabled plugin has a panel."
            : `Type /panel and one of: ${panels.map(pluginPanelCommandArgument).join(", ")}.`,
        );
        return "blocked";
      }
      open(panel);
      return "sent";
    },
    [cliSlashCommandNames, open, opener?.available, panels, sessionId],
  );

  const appCommands = useMemo<AppSlashCommand[]>(() => {
    if (!sessionId || !opener?.available || cliSlashCommandNames.has("panel")) return [];
    return panels.map((panel) => ({
      value: `panel ${pluginPanelCommandArgument(panel)}`,
      description: `${panel.title} (plugin ${panel.pluginName})`,
      keywords: ["panel", "plugin", panel.pluginName.toLowerCase(), panel.id],
      run: () => open(panel),
    }));
  }, [cliSlashCommandNames, open, opener?.available, panels, sessionId]);

  return useMemo(() => ({ appCommands, handleCommandText }), [appCommands, handleCommandText]);
}
