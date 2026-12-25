// A global shortcut setting (a switch plus a recorder), shared by Quick Entry
// (specs/desktop-windows.md §3) and Appshots (specs/appshots.md). The shortcut is recorded in place
// and checked against system combinations, Orvlet's own shortcuts and the other global shortcuts;
// Main reports whether another app owns it.
import { useCallback, useEffect, useState } from "react";
import {
  SHORTCUT_COMMANDS,
  formatQuickEntryShortcut,
  quickEntryAcceleratorFromEvent,
  quickEntryShortcutToAppBinding,
  validateQuickEntryShortcut,
  type QuickEntryStatus,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Kbd } from "@/components/ui/kbd.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { isSamePhysicalBinding } from "@/shortcuts/conflicts.js";
import { setShortcutRecordingActive as setRendererShortcutRecordingActive } from "@/shortcuts/bindings.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";

export interface GlobalShortcutSettingRowsProps {
  enabled: boolean;
  shortcut: string;
  defaultShortcut: string;
  save(patch: { enabled?: boolean; shortcut?: string }): Promise<void>;
  /** Registration status supplied by a settings owner that already refreshes it. */
  status?: QuickEntryStatus | null;
  readStatus: (() => Promise<QuickEntryStatus | null>) | undefined;
  /** Other global shortcuts this one must not take, with their names. */
  otherGlobalShortcuts: ReadonlyArray<{ accelerator: string; name: string }>;
  /** Message ids: title, description, shortcutLabel, inUse, saveFailed. */
  messages: { title: string; description: string; shortcutLabel: string; inUse: string; saveFailed: string };
  /** Literal English copy for a feature without catalog messages, such as global dictation. */
  copy?: {
    title?: string;
    description?: string;
    shortcutLabel?: string;
    inUse?: string;
    invalid?: string;
    unsupported?: string;
    saveFailed?: string;
  };
  disabled?: boolean;
  testIdPrefix: string;
  logScope: string;
}

export function GlobalShortcutSettingRows(props: GlobalShortcutSettingRowsProps) {
  const { enabled, shortcut, defaultShortcut, readStatus, otherGlobalShortcuts, messages } = props;
  const { intl } = useOrvletIntl();
  const t = useCallback(
    (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values),
    [intl],
  );
  const platform = useOptionalPlatform();
  const effectiveBindings = useEffectiveShortcutBindings();
  const [readStatusResult, setStatus] = useState<QuickEntryStatus | null>(null);
  const status = props.status ?? readStatusResult;
  const [recording, setRecording] = useState(false);
  const [recordError, setRecordError] = useState<string | null>(null);
  const title = props.copy?.title ?? t(messages.title);
  const description = props.copy?.description ?? t(messages.description);
  const shortcutLabel = props.copy?.shortcutLabel ?? t(messages.shortcutLabel);

  const refreshStatus = useCallback(() => {
    if (!readStatus) return;
    void readStatus()
      .then(setStatus)
      .catch((error: unknown) => {
        logger.warn(`[settings] reading the ${props.logScope} status failed`, { error: String(error) });
      });
  }, [props.logScope, readStatus]);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus, enabled, shortcut]);

  const save = useCallback(
    async (patch: { enabled?: boolean; shortcut?: string }) => {
      try {
        await props.save(patch);
      } catch (error) {
        logger.warn(`[settings] saving ${props.logScope} failed`, { error: String(error) });
        toast(props.copy?.saveFailed ?? t(messages.saveFailed), { variant: "warning" });
      }
      refreshStatus();
    },
    [messages.saveFailed, props, refreshStatus, t],
  );

  const stopRecording = useCallback(() => {
    setRecording(false);
    setRecordError(null);
    setRendererShortcutRecordingActive(false);
    platform?.setShortcutRecordingActive?.(false);
  }, [platform]);

  const conflictMessage = useCallback(
    (accelerator: string): string | null => {
      const validation = validateQuickEntryShortcut(accelerator);
      if (!validation.ok) {
        return t(`settings.quickEntry.error.${validation.reason}`);
      }
      const other = otherGlobalShortcuts.find((entry) => entry.accelerator === accelerator);
      if (other) return t("settings.globalShortcut.error.other", { name: other.name });
      const appBinding = quickEntryShortcutToAppBinding(accelerator);
      if (appBinding) {
        for (const entry of SHORTCUT_COMMANDS) {
          const bindings = effectiveBindings[entry.id] ?? [];
          if (bindings.some((binding) => isSamePhysicalBinding(binding, appBinding))) {
            return t("settings.quickEntry.error.app", {
              command: t(`settings.shortcuts.command.${entry.id}`),
            });
          }
        }
      }
      return null;
    },
    [effectiveBindings, otherGlobalShortcuts, t],
  );

  useEffect(() => {
    if (!recording) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        stopRecording();
        return;
      }
      const accelerator = quickEntryAcceleratorFromEvent(event);
      if (accelerator === "pending") return;
      if (accelerator === null) {
        setRecordError(t("settings.quickEntry.error.format"));
        return;
      }
      const message = conflictMessage(accelerator);
      if (message) {
        setRecordError(message);
        return;
      }
      setRecordError(null);
      stopRecording();
      void save({ shortcut: accelerator });
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [conflictMessage, recording, save, stopRecording, t]);

  useEffect(
    () => () => {
      // Leaving Settings while recording must not leave the menu accelerators off.
      setRendererShortcutRecordingActive(false);
      platform?.setShortcutRecordingActive?.(false);
    },
    [platform],
  );

  const startRecording = () => {
    setRecordError(null);
    setRecording(true);
    setRendererShortcutRecordingActive(true);
    platform?.setShortcutRecordingActive?.(true);
  };

  if (!readStatus && props.status === undefined) {
    return null;
  }

  const registrationError = enabled && status?.supported === false
    ? props.copy?.unsupported ?? null
    : enabled && status?.error === "in-use"
      ? props.copy?.inUse ?? t(messages.inUse)
      : enabled && status?.error === "invalid"
        ? props.copy?.invalid ?? t("settings.quickEntry.error.format")
        : null;
  const message = recordError ?? registrationError;

  return (
    <>
      <SettingsRow
        label={title}
        description={description}
        control={
          <Switch
            aria-label={title}
            checked={enabled}
            disabled={props.disabled || status?.supported === false}
            data-testid={props.testIdPrefix}
            onCheckedChange={(next) => {
              void save({ enabled: next });
            }}
          />
        }
      />
      {enabled ? (
        <SettingsRow
          label={shortcutLabel}
          description={recording ? (recordError ?? t("settings.quickEntry.recordingHint")) : message}
          control={
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid={`${props.testIdPrefix}-shortcut`}
                aria-live="polite"
                aria-label={
                  recording
                    ? t("settings.quickEntry.recording")
                    : `${t("settings.quickEntry.record")}: ${formatQuickEntryShortcut(shortcut)}`
                }
                disabled={props.disabled || status?.supported === false}
                onClick={() => (recording ? stopRecording() : startRecording())}
                onBlur={() => {
                  if (recording) stopRecording();
                }}
              >
                {recording ? t("settings.quickEntry.recording") : <Kbd>{formatQuickEntryShortcut(shortcut)}</Kbd>}
              </Button>
              {shortcut !== defaultShortcut && !recording ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => void save({ shortcut: defaultShortcut })}>
                  {t("settings.quickEntry.reset")}
                </Button>
              ) : null}
            </div>
          }
        />
      ) : null}
    </>
  );
}
