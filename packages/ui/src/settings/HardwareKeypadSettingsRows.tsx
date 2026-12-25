// Settings → General → Hardware keypad (specs/hardware-keypad-adapter.md): bind the keys a macro
// keypad sends (F13–F24 or a modifier chord) to Orvlet actions. The keys become system-wide
// shortcuts only while the switch is on. macOS desktop only.
import { useCallback, useEffect, useState } from "react";
import { formatQuickEntryShortcut, quickEntryAcceleratorFromEvent } from "@orvlet/shared";
import {
  KEYPAD_ACTIONS,
  KEYPAD_ACTION_LABELS,
  keypadBindingsSchema,
  type KeypadAction,
  type KeypadBinding,
  type KeypadStatus,
} from "@orvlet/shared/hardware-keypad";
import { Button } from "@/components/ui/button.js";
import { Kbd } from "@/components/ui/kbd.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { setShortcutRecordingActive as setRendererShortcutRecordingActive } from "@/shortcuts/bindings.js";

export const TID_KEYPAD_SWITCH = "settings-keypad-enabled";

/** The bindings after setting (or clearing, with null) the key of one action. Pure. */
export function withKeypadBinding(
  bindings: readonly KeypadBinding[],
  action: KeypadAction,
  accelerator: string | null,
): KeypadBinding[] {
  const others = bindings.filter((binding) => binding.action !== action && binding.accelerator !== accelerator);
  return accelerator ? [...others, { action, accelerator }] : others;
}

/** The status sentence for one action. Pure. */
export function describeKeypadActionStatus(status: KeypadStatus | null, action: KeypadAction): string | null {
  const failure = status?.failed.find((item) => item.action === action);
  if (!failure) return null;
  if (failure.reason === "in-use") return "Another app or macOS already uses this key.";
  if (failure.reason === "duplicate") return "This key is bound to another action.";
  return "This key cannot be used as a shortcut.";
}

export function HardwareKeypadSettingsRows() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const enabled = settings?.hardwareKeypadEnabled === true;
  const parsed = keypadBindingsSchema.safeParse(settings?.hardwareKeypadBindings ?? []);
  const bindings = parsed.success ? parsed.data : [];
  const [recording, setRecording] = useState<KeypadAction | null>(null);
  const [status, setStatus] = useState<KeypadStatus | null>(null);

  const refreshStatus = useCallback(() => {
    void platform
      ?.getHardwareKeypadStatus?.()
      .then(setStatus)
      .catch(() => setStatus(null));
  }, [platform]);
  useEffect(refreshStatus, [refreshStatus, enabled, settings?.hardwareKeypadBindings]);

  const save = useCallback(
    async (patch: { hardwareKeypadEnabled?: boolean; hardwareKeypadBindings?: KeypadBinding[] }) => {
      try {
        await update(patch);
        platform?.syncAppSettings?.(patch);
        setTimeout(refreshStatus, 100);
      } catch (error) {
        logger.warn("[settings] saving the hardware keypad failed", { error: String(error) });
      }
    },
    [platform, refreshStatus, update],
  );

  const stopRecording = useCallback(() => {
    setRecording(null);
    setRendererShortcutRecordingActive(false);
    platform?.setShortcutRecordingActive?.(false);
  }, [platform]);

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
      if (accelerator === "pending" || accelerator === null) return;
      const action = recording;
      stopRecording();
      void save({ hardwareKeypadBindings: withKeypadBinding(bindings, action, accelerator) });
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [bindings, recording, save, stopRecording]);

  useEffect(
    () => () => {
      setRendererShortcutRecordingActive(false);
      platform?.setShortcutRecordingActive?.(false);
    },
    [platform],
  );

  const startRecording = (action: KeypadAction) => {
    setRecording(action);
    setRendererShortcutRecordingActive(true);
    platform?.setShortcutRecordingActive?.(true);
  };

  return (
    <>
      <SettingsRow
        label="Hardware keypad"
        description="Use the keys of a macro keypad (for example F13–F24) as system-wide Orvlet shortcuts. Approve and Deny act only when Orvlet is already in front; otherwise the key shows the waiting task."
        control={
          <Switch
            checked={enabled}
            data-testid={TID_KEYPAD_SWITCH}
            aria-label="Hardware keypad"
            onCheckedChange={(checked) => void save({ hardwareKeypadEnabled: checked })}
          />
        }
      />
      {enabled
        ? KEYPAD_ACTIONS.map((action) => {
            const binding = bindings.find((item) => item.action === action);
            const problem = describeKeypadActionStatus(status, action);
            return (
              <SettingsRow
                key={action}
                label={KEYPAD_ACTION_LABELS[action]}
                description={recording === action ? "Press the keypad key, or Escape to cancel." : (problem ?? undefined)}
                control={
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={`settings-keypad-${action}`}
                      onClick={() => (recording === action ? stopRecording() : startRecording(action))}
                    >
                      {recording === action ? "Press a key…" : binding ? <Kbd>{formatQuickEntryShortcut(binding.accelerator)}</Kbd> : "Set key"}
                    </Button>
                    {binding && recording !== action ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`Clear the key for ${KEYPAD_ACTION_LABELS[action]}`}
                        onClick={() => void save({ hardwareKeypadBindings: withKeypadBinding(bindings, action, null) })}
                      >
                        Clear
                      </Button>
                    ) : null}
                  </div>
                }
              />
            );
          })
        : null}
    </>
  );
}
