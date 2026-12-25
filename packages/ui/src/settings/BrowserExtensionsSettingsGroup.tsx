// Settings → Browser → "Extensions" (specs/browser-use.md, "Browser management"): unpacked extensions
// loaded into the built-in browser's shared profile. Main asks for the folder; nothing is installed
// from a store and nothing is updated over the network.
import { useCallback, useEffect, useState } from "react";
import type { BrowserExtensionsState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

export function BrowserExtensionsSettingsGroup() {
  const extensions = useOptionalPlatform()?.browserExtensions;
  const [state, setState] = useState<BrowserExtensionsState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    if (!extensions) return;
    void extensions.list().then(setState, (error: unknown) => logger.warn("[browser-extensions] listing failed", error));
  }, [extensions]);
  useEffect(() => refresh(), [refresh]);

  if (!extensions) return null;
  const run = async (work: () => Promise<BrowserExtensionsState>) => {
    setBusy(true);
    try {
      setState(await work());
    } catch (error) {
      logger.warn("[browser-extensions] change failed", error);
      setNotice("The extension could not be changed.");
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await extensions.add();
      setState(result.state);
      if (!result.ok && !result.canceled) setNotice(result.message ?? "The extension could not be loaded.");
    } catch (error) {
      logger.warn("[browser-extensions] add failed", error);
      setNotice("The extension could not be loaded.");
    } finally {
      setBusy(false);
    }
  };
  const list = state?.extensions ?? [];
  return (
    <section className="space-y-3" data-testid="settings-browser-extensions">
      <h3 className="text-ui-lg font-semibold text-foreground">Extensions</h3>
      <SettingsGroupCard>
        <SettingsRow
          label="Unpacked extensions"
          description="Load an extension folder (with its manifest.json) into the built-in browser's shared profile: your own tabs and agent tabs of projects that share that profile. Per-task and temporary profiles never get extensions. Only part of the Chrome extension API is available; store installs and automatic updates are not supported."
          control={
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void add()} data-testid="settings-browser-extensions-add">
              Load unpacked extension…
            </Button>
          }
          detail={
            <div className="space-y-1">
              {notice ? (
                <p role="status" className="text-ui-sm text-foreground-subtle" data-testid="settings-browser-extensions-notice">
                  {notice}
                </p>
              ) : null}
              {state && list.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No extensions are loaded.</p> : null}
              <ul className="space-y-1" data-testid="settings-browser-extensions-list">
                {list.map((extension) => (
                  <li key={extension.path} className="flex items-center justify-between gap-3 text-ui-sm" data-testid="settings-browser-extension" data-path={extension.path} data-loaded={extension.loaded ? "true" : "false"}>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-foreground">
                        {extension.name}
                        {extension.version ? ` ${extension.version}` : ""}
                      </span>
                      <span className="block truncate text-foreground-subtle" title={extension.path}>
                        {extension.error ?? (extension.loaded ? "On" : extension.enabled ? "Not loaded" : "Off")} · {extension.path}
                      </span>
                    </span>
                    <Switch
                      checked={extension.enabled}
                      disabled={busy}
                      aria-label={`Turn ${extension.name} ${extension.enabled ? "off" : "on"}`}
                      data-testid="settings-browser-extension-toggle"
                      onCheckedChange={(enabled) => void run(() => extensions.setEnabled(extension.path, enabled))}
                    />
                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => extensions.remove(extension.path))} data-testid="settings-browser-extension-remove">
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          }
        />
      </SettingsGroupCard>
    </section>
  );
}
