/**
 * Terminal panel header settings (specs/ui-in-context-settings.md, P4-1): terminal font family and
 * "keep terminals running after quit". Uses the same setting keys as Settings → Terminal
 * (`terminalFontFamily`, `terminalKeepRunningAfterQuit`); nothing is renamed or reset.
 */
import { Settings2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useServices } from "@/hooks/useServices.js";
import { useLocalSettingsUpdate, useSettings } from "@/hooks/useSettingService.js";
import { consumeTerminalSettingsRequest, observeTerminalSettingsRequest } from "@/lib/terminalSettingsRequest.js";
import { logger } from "@/logger.js";
import {
  keepRunningOffNeedsConfirm,
  normalizeTerminalFontFamily,
  terminalFontFamilyChanged,
} from "@/terminal/terminalHeaderMenuModel.js";

export function TerminalHeaderSettingsMenu() {
  const services = useServices();
  const updateLocalSettings = useLocalSettingsUpdate();
  const { update: updateSharedSettings } = useSettings();
  const [open, setOpen] = useState(false);
  const [stored, setStored] = useState("");
  const [draft, setDraft] = useState("");
  const [keepRunning, setKeepRunning] = useState(false);
  const [predictiveEcho, setPredictiveEcho] = useState(true);
  const [confirmClose, setConfirmClose] = useState(true);
  const [status, setStatus] = useState({ supported: true, running: 0, otherVersion: false });
  const [confirmOff, setConfirmOff] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [settings, next] = await Promise.all([
        services.settingService.get(),
        services.terminalService.getBackgroundTerminalStatus(),
      ]);
      const font = settings.terminalFontFamily ?? "";
      setStored(font);
      setDraft(font);
      setKeepRunning(settings.terminalKeepRunningAfterQuit === true);
      setPredictiveEcho(settings.terminalPredictiveEcho !== false);
      setConfirmClose(settings.confirmCloseRunningTerminal !== false);
      setStatus({ supported: next.supported, running: next.running, otherVersion: next.otherVersion === true });
    } catch (refreshError) {
      logger.warn("[TerminalHeaderMenu] load failed", refreshError);
    }
  }, [services.settingService, services.terminalService]);

  // Row 2942: Settings > Terminal (new layout) asks for this popover; consumed on mount or at once.
  useEffect(() => {
    if (consumeTerminalSettingsRequest()) setOpen(true);
    return observeTerminalSettingsRequest(() => {
      if (consumeTerminalSettingsRequest()) setOpen(true);
    });
  }, []);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const saveFont = async () => {
    setError(null);
    try {
      const value = normalizeTerminalFontFamily(draft);
      await updateLocalSettings({ terminalFontFamily: value });
      setStored(value);
      setDraft(value);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    }
  };

  const applyKeepRunning = async (next: boolean) => {
    setError(null);
    setConfirmOff(false);
    try {
      await updateLocalSettings({ terminalKeepRunningAfterQuit: next });
      if (!next) await services.terminalService.endBackgroundTerminals();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : String(updateError));
    } finally {
      await refresh();
    }
  };

  const applyPredictiveEcho = async (next: boolean) => {
    setError(null);
    setPredictiveEcho(next);
    try {
      await updateSharedSettings({ terminalPredictiveEcho: next });
    } catch (updateError) {
      setPredictiveEcho(!next);
      setError(updateError instanceof Error ? updateError.message : String(updateError));
    }
  };

  const applyConfirmClose = async (next: boolean) => {
    setError(null);
    setConfirmClose(next);
    try {
      await updateSharedSettings({ confirmCloseRunningTerminal: next });
    } catch (updateError) {
      setConfirmClose(!next);
      setError(updateError instanceof Error ? updateError.message : String(updateError));
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 gap-1 px-2 text-ui-sm text-foreground-subtle hover:text-foreground"
          title="Terminal settings"
          aria-label="Terminal settings"
          data-testid="terminal-header-settings"
        >
          <Settings2 className="size-3.5" aria-hidden="true" />
          <span>Terminal settings</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3 text-ui-sm" data-testid="terminal-header-settings-panel">
        <label className="block space-y-1">
          <span className="font-medium">Terminal font</span>
          <input
            className="h-8 w-full rounded-md border border-border bg-background px-2"
            value={draft}
            placeholder="Default monospace font"
            aria-label="Terminal font family"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && terminalFontFamilyChanged(stored, draft)) void saveFont();
            }}
          />
        </label>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!terminalFontFamilyChanged(stored, draft)}
          onClick={() => void saveFont()}
          data-testid="terminal-header-font-save"
        >
          Save font
        </Button>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-1"
            checked={predictiveEcho}
            data-testid="terminal-header-predictive-echo"
            onChange={(event) => void applyPredictiveEcho(event.target.checked)}
          />
          <span>
            Predictive local echo
            <span className="block text-ui-sm text-foreground-subtle">
              Show typing immediately in SSH and mosh terminals.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-1"
            checked={confirmClose}
            data-testid="terminal-header-confirm-close"
            onChange={(event) => void applyConfirmClose(event.target.checked)}
          />
          <span>
            Confirm before closing a running terminal
            <span className="block text-ui-sm text-foreground-subtle">
              Ask first when a foreground command is still active.
            </span>
          </span>
        </label>
        {status.supported ? (
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1"
              checked={keepRunning}
              data-testid="terminal-header-keep-running"
              onChange={(event) => {
                const next = event.target.checked;
                if (!next && keepRunningOffNeedsConfirm(status.running, status.otherVersion)) setConfirmOff(true);
                else void applyKeepRunning(next);
              }}
            />
            <span>Keep terminals running after quit</span>
          </label>
        ) : null}
        {confirmOff ? (
          <div role="alert" className="space-y-2 rounded-md bg-warning/15 p-2" data-testid="terminal-header-keep-confirm">
            <p>Turning this off ends the background terminal process and every shell it runs.</p>
            <div className="flex gap-2">
              <Button type="button" size="xs" variant="ghost" onClick={() => setConfirmOff(false)}>
                Cancel
              </Button>
              <Button type="button" size="xs" onClick={() => void applyKeepRunning(false)}>
                End and turn off
              </Button>
            </div>
          </div>
        ) : null}
        {error ? <p className="text-destructive">{error}</p> : null}
      </PopoverContent>
    </Popover>
  );
}
