/**
 * Settings → Terminal → Background terminals (specs/persistent-terminals.md): the opt-in switch,
 * how many shells the terminal host runs, and End all background terminals. Rendered with the
 * local Host's services: the setting and the host belong to this Mac.
 */
import { useCallback, useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { useLocalSettingsUpdate, useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

function formatRunning(count: number): string {
  return count === 1 ? "1 running" : `${count} running`;
}

export function BackgroundTerminalsGroup() {
  const services = useServices();
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const settings = useOptionalSettingsSnapshot();
  const write = useLocalSettingsUpdate();
  const enabled = settings?.terminalKeepRunningAfterQuit === true;
  const keepAgents = settings?.herdKeepAgentsRunning === true;
  const [status, setStatus] = useState<{ supported: boolean; running: number; otherVersion?: boolean } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await services.terminalService.getBackgroundTerminalStatus());
    } catch (refreshError) {
      logger.warn("[BackgroundTerminals] status failed", refreshError);
      setStatus({ supported: false, running: 0 });
    }
  }, [services.terminalService]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const endAll = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await services.terminalService.endBackgroundTerminals();
    } catch (endError) {
      setError(endError instanceof Error ? endError.message : String(endError));
    } finally {
      setBusy(false);
      await refresh();
    }
  }, [refresh, services.terminalService]);

  const setKeepRunning = useCallback(
    async (next: boolean) => {
      setBusy(true);
      setError(null);
      try {
        await write({ terminalKeepRunningAfterQuit: next });
        // Turning it off ends the host and its shells (spec: Settings and controls).
        if (!next) await services.terminalService.endBackgroundTerminals();
      } catch (updateError) {
        setError(updateError instanceof Error ? updateError.message : String(updateError));
      } finally {
        setBusy(false);
        await refresh();
      }
    },
    [refresh, write, services.terminalService],
  );

  const setKeepAgentsRunning = useCallback(
    async (next: boolean) => {
      setError(null);
      try {
        // Applies to agents started from now on; agents already running stay where they are.
        await write({ herdKeepAgentsRunning: next });
      } catch (updateError) {
        setError(updateError instanceof Error ? updateError.message : String(updateError));
      }
    },
    [write],
  );

  if (status && !status.supported) return null;
  const running = status?.running ?? 0;
  // A background terminal process of another Orvlet version (specs/persistent-terminals.md,
  // "Version handshake"): its shells cannot be listed here, but it can be ended.
  const otherVersion = status?.otherVersion === true;

  return (
    <SettingsSubsection title={t("settings.terminal.backgroundGroup")}>
      <SwitchRow
        label={t("settings.terminalKeepRunning")}
        description={t("settings.terminalKeepRunningDescription")}
        checked={enabled}
        disabled={busy}
        testId="settings-terminal-keep-running"
        onChange={(next) => {
          if (!next && (running > 0 || otherVersion)) {
            setConfirmOff(true);
            return;
          }
          void setKeepRunning(next);
        }}
      />
      <SwitchRow
        label="Keep coding agents running after quit"
        description="Coding agents started from Orvlet also run in the background terminal process, so a long task continues after you close the window or quit. Up to 16 agents."
        checked={enabled && keepAgents}
        disabled={busy || !enabled}
        testId="settings-herd-keep-agents-running"
        onChange={(next) => void setKeepAgentsRunning(next)}
      />
      <SettingsRow
        label="Background terminals"
        // The action label is longer than the default control column; the wide column fits it.
        controlLayout="wide"
        description={
          error
            ? error
            : otherVersion
              ? "A background terminal process from another version of Orvlet is running. Ending it stops its shells and anything running in them."
              : running > 0
                ? `${formatRunning(running)}. Ending them stops their shells and anything running in them.`
                : "None running."
        }
        control={
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={busy || (running === 0 && !otherVersion)}
            data-testid="settings-terminal-end-background"
            onClick={() => void endAll()}
          >
            End all background terminals
          </Button>
        }
      />
      <AlertDialog open={confirmOff} onOpenChange={setConfirmOff}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {otherVersion
                ? "End the background terminal process?"
                : running === 1
                  ? "End 1 background terminal?"
                  : `End ${running} background terminals?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              Turning this off ends the background terminal process and every shell it runs, including
              terminals open in other windows.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmOff(false);
                void setKeepRunning(false);
              }}
            >
              End and turn off
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSubsection>
  );
}
