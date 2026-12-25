/**
 * The composer's "Browser" toggle (specs/ui-in-context-settings.md, P4-3): it enables or disables the
 * bundled Browser Use tool with the same plugin store the Settings > Browser page uses. It only
 * enables the tool; the existing approval flow still asks before the first browser step.
 */
import { useEffect, useState } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";

/** The bundled Browser Use plugin (fixed local data, not a vendor service). */
const BROWSER_USE_PLUGIN_ID = "browser-use@orvlet-plugins-official";

export function ComposerBrowserUseRow({ workspacePath, workspaceIdentity }: { workspacePath?: string; workspaceIdentity?: string }) {
  const { intl } = useOrvletIntl();
  const services = useOptionalServices();
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const plugins = usePluginManagementStore((state) => state.plugins);
  const loading = usePluginManagementStore((state) => state.loading);
  const toggling = usePluginManagementStore((state) => state.togglingPluginId);
  const initialize = usePluginManagementStore((state) => state.initialize);
  const setEnabled = usePluginManagementStore((state) => state.setEnabled);
  const refreshPlugins = usePluginManagementStore((state) => state.refresh);
  const storeError = usePluginManagementStore((state) => state.lastFailedPluginId === BROWSER_USE_PLUGIN_ID ? state.error : null);
  const [error, setError] = useState<string | null>(null);
  const plugin = plugins.find((item) => item.id === BROWSER_USE_PLUGIN_ID);
  useEffect(() => {
    if (!workspacePath || !services) return;
    void initialize({ workspacePath, workspaceIdentity, pluginService: services.pluginManagementService }).catch((failure: unknown) => {
      logger.warn("[composer-tool-settings] browser plugin list failed", String(failure));
    });
  }, [initialize, services, workspaceIdentity, workspacePath]);
  const toggle = async (next: boolean) => {
    if (!services) return;
    setError(null);
    try {
      const applied = await setEnabled(BROWSER_USE_PLUGIN_ID, next, services.pluginManagementService);
      // The toggle's own reload can reuse a list fetched before the write; read the host again so the switch shows what was saved.
      await refreshPlugins(services.pluginManagementService);
      if (!applied) setError("Could not change the browser.");
    } catch (failure) {
      logger.warn("[composer-tool-settings] enabling the browser failed", String(failure));
      setError("Could not change the browser.");
    }
  };
  return (
    <li className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="text-ui-base">Browser</div>
        <div className="text-ui-sm text-muted-foreground">
          Let the agent use the built-in browser. It asks before its first step on a site.
        </div>
        <button
          type="button"
          className="text-ui-sm text-muted-foreground underline"
          onClick={() => {
            setPendingSettingsSectionIntent("browser");
            openSettingsTab?.();
          }}
        >
          More in Settings
        </button>
        {error || storeError ? <p className="text-ui-sm text-destructive" role="alert">{error ?? storeError}</p> : null}
        {!plugin && !loading ? <p className="text-ui-sm text-muted-foreground">The browser is not installed in this project.</p> : null}
      </div>
      <input
        type="checkbox"
        role="switch"
        data-testid="composer-tool-browserUse"
        data-plugin={plugin ? "present" : "missing"}
        data-plugin-enabled={String(plugin?.enabled)}
        aria-label={intl.formatMessage({ id: "settings.browser.control.title" })}
        checked={plugin?.enabled === true}
        disabled={!plugin || loading || toggling === BROWSER_USE_PLUGIN_ID}
        onChange={(event) => void toggle(event.target.checked)}
      />
    </li>
  );
}
