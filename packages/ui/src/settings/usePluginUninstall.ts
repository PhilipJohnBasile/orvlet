import { useCallback, useMemo, useState } from "react";
import type { OrvletInstalledPluginSummary, OrvletPluginInfo } from "@orvlet/shared";
import type { IPluginManagementService } from "@orvlet/services";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";

interface UsePluginUninstallInput {
  pluginService: IPluginManagementService;
  installedPlugins: OrvletInstalledPluginSummary[];
  plugins: OrvletPluginInfo[];
  operationId: string | null;
  // Removing it makes the plugin's provided skills/commands fail, and the caller then enters the unified "capability changed after update" termination logic.
  onAfterUninstall: () => Promise<void>;
}

interface PluginUninstallController {
  pendingPlugin: OrvletPluginInfo | OrvletInstalledPluginSummary | null;
  uninstalling: boolean;
  requestUninstall: (pluginId: string) => void;
  cancelUninstall: () => void;
  confirmUninstall: () => Promise<void>;
}

/**
 * Centralized plugin uninstall confirmation flow: every UI entry point (installed details, marketplace panels) starts uninstall through it,
 * sharing the same pending state, target confirmation, and uninstall completion logic.
 */
export function usePluginUninstall({
  pluginService,
  installedPlugins,
  plugins,
  operationId,
  onAfterUninstall,
}: UsePluginUninstallInput): PluginUninstallController {
  const uninstallPlugin = usePluginManagementStore((state) => state.uninstallPlugin);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const pendingPlugin = useMemo(() => {
    if (!pendingId) return null;
    return (
      installedPlugins.find((item) => item.id === pendingId) ??
      plugins.find((item) => item.id === pendingId) ??
      null
    );
  }, [installedPlugins, pendingId, plugins]);

  const uninstalling = pendingId !== null && operationId === `plugin:uninstall:${pendingId}`;

  const requestUninstall = useCallback((pluginId: string) => {
    setPendingId(pluginId);
  }, []);

  const cancelUninstall = useCallback(() => {
    setPendingId(null);
  }, []);

  const confirmUninstall = useCallback(async () => {
    if (!pendingId) return;
    await uninstallPlugin(pendingId, pluginService);
    await onAfterUninstall();
    setPendingId(null);
  }, [pluginService, onAfterUninstall, pendingId, uninstallPlugin]);

  return { pendingPlugin, uninstalling, requestUninstall, cancelUninstall, confirmUninstall };
}
