// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → Terminal → Interactive shell & closing (specs/terminal-runtime-upgrades.md):
// default interactive shell selector with custom executable validation, plus opt-out toggle for
// closing terminals with an active foreground child process.
import { useCallback, useEffect, useState } from "react";
import {
  TERMINAL_SHELL_DEFAULT,
  validateTerminalShellPath,
  type AvailableInteractiveShellsResult,
} from "@orvlet/shared/terminal-shell-preference";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { shouldConfirmCloseRunningTerminal } from "@/terminal/terminalCloseConfirmation.js";

const CUSTOM_SHELL_OPTION = "__custom__";

export function TerminalRuntimeSettingsGroup() {
  const services = useServices();
  const { settings, update } = useSettings();
  const [available, setAvailable] = useState<AvailableInteractiveShellsResult>({
    defaultShell: null,
    shells: [],
  });
  const [customEdit, setCustomEdit] = useState<string | null>(null);
  const [shellError, setShellError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const storedShell = settings?.terminalShellPreference?.trim() || TERMINAL_SHELL_DEFAULT;
  const confirmClose = shouldConfirmCloseRunningTerminal(settings?.confirmCloseRunningTerminal);
  const isDetectedShell = available.shells.some((shell) => shell.path === storedShell);
  const isStoredCustom = storedShell !== TERMINAL_SHELL_DEFAULT && !isDetectedShell;

  useEffect(() => {
    let cancelled = false;
    const listShells = services.terminalService.listAvailableShells;
    if (!listShells) return;
    void listShells()
      .then((result) => {
        if (!cancelled) setAvailable(result);
      })
      .catch((error: unknown) => {
        logger.warn("[TerminalRuntimeSettings] detecting installed shells failed", error);
      });
    return () => {
      cancelled = true;
    };
  }, [services.terminalService]);

  const customDraft = customEdit ?? (isStoredCustom ? storedShell : "");
  useEffect(() => {
    if (customEdit !== storedShell) return;
    setCustomEdit(null);
    setShellError(null);
  }, [customEdit, storedShell]);

  const selectValue = customEdit !== null || isStoredCustom ? CUSTOM_SHELL_OPTION : storedShell;

  const handleSelectShell = useCallback(
    async (value: string) => {
      setShellError(null);
      if (value === CUSTOM_SHELL_OPTION) {
        setCustomEdit(isStoredCustom ? storedShell : "");
        return;
      }
      setBusy(true);
      try {
        await update({ terminalShellPreference: value });
        setCustomEdit(null);
      } catch (error) {
        setShellError(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [isStoredCustom, storedShell, update],
  );

  const handleSaveCustomShell = useCallback(async () => {
    const syntax = validateTerminalShellPath(customDraft);
    if (!syntax.ok) {
      setShellError(syntax.error);
      return;
    }
    setBusy(true);
    setShellError(null);
    try {
      const validateOnHost = services.terminalService.validateShellPath;
      if (validateOnHost) {
        const verified = await validateOnHost({ path: syntax.path });
        if (!verified.ok) {
          setShellError(verified.error);
          return;
        }
      }
      await update({ terminalShellPreference: syntax.path });
      setCustomEdit(null);
    } catch (error) {
      setShellError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [customDraft, services.terminalService, update]);

  const handleConfirmCloseChange = useCallback(
    async (next: boolean) => {
      setBusy(true);
      try {
        await update({ confirmCloseRunningTerminal: next });
      } catch (error) {
        logger.warn("[TerminalRuntimeSettings] saving close confirmation failed", error);
      } finally {
        setBusy(false);
      }
    },
    [update],
  );

  const defaultLabel = available.defaultShell
    ? `System default (${available.defaultShell})`
    : "System default";
  const customDirty = customDraft.trim() !== (isStoredCustom ? storedShell : "");

  return (
    <SettingsSubsection title="Shell & closing">
      <SettingsRow
        label="Default interactive shell"
        description="Choose which shell new integrated terminals start. If a saved custom executable is missing later, Orvlet falls back to your system login shell with a warning."
        control={
          <Select
            value={selectValue}
            disabled={busy}
            onValueChange={(next) => void handleSelectShell(next)}
          >
            <SelectTrigger
              size="lg"
              className="w-70 min-w-0 justify-between"
              aria-label="Default interactive shell"
              data-testid="settings-terminal-shell-select"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={TERMINAL_SHELL_DEFAULT}>{defaultLabel}</SelectItem>
              {available.shells.map((shell) => (
                <SelectItem key={shell.path} value={shell.path}>
                  {`${shell.label} (${shell.path})`}
                </SelectItem>
              ))}
              <SelectItem value={CUSTOM_SHELL_OPTION}>Custom executable path…</SelectItem>
            </SelectContent>
          </Select>
        }
        detail={
          selectValue === CUSTOM_SHELL_OPTION ? (
            <div className="w-full space-y-2 pt-1">
              <div className="flex w-full min-w-0 items-center gap-2">
                <Input
                  size="lg"
                  value={customDraft}
                  aria-label="Custom shell executable path"
                  placeholder="/opt/homebrew/bin/fish"
                  disabled={busy}
                  data-testid="settings-terminal-shell-custom-input"
                  className="min-w-0 flex-1 font-mono"
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setCustomEdit(next);
                    if (next.trim().length === 0) {
                      setShellError(null);
                      return;
                    }
                    const check = validateTerminalShellPath(next);
                    setShellError(check.ok ? null : check.error);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && customDirty && !busy) {
                      event.preventDefault();
                      void handleSaveCustomShell();
                    }
                  }}
                />
                <Button
                  type="button"
                  size="lg"
                  disabled={busy || !customDirty}
                  data-testid="settings-terminal-shell-custom-save"
                  onClick={() => void handleSaveCustomShell()}
                >
                  Save
                </Button>
              </div>
              {shellError ? (
                <p
                  role="alert"
                  className="text-ui-sm text-destructive"
                  data-testid="settings-terminal-shell-error"
                >
                  {shellError}
                </p>
              ) : (
                <p className="text-ui-sm text-foreground-subtle">
                  Enter a single absolute path to a shell binary (arguments are not evaluated).
                </p>
              )}
            </div>
          ) : shellError ? (
            <p
              role="alert"
              className="text-ui-sm text-destructive"
              data-testid="settings-terminal-shell-error"
            >
              {shellError}
            </p>
          ) : null
        }
      />
      <SwitchRow
        label="Confirm before closing a running terminal"
        description="Ask for confirmation before closing a terminal tab or pane while a foreground command is running."
        checked={confirmClose}
        disabled={busy}
        testId="settings-terminal-confirm-close"
        onChange={(next) => void handleConfirmCloseChange(next)}
      />
    </SettingsSubsection>
  );
}
