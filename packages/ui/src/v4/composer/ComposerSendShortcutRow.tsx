// Settings → General → "Send messages with" (specs/conversation-actions.md "Send shortcut").
import { useCallback, useMemo } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { runSettingsSave } from "@/settings/settingsSave.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { resolveEffectiveShortcutBindings } from "@/shortcuts/bindings.js";
import { formatShortcutBindingLabelParts } from "@/shortcuts/label.js";
import {
  buildComposerSendModeOverrides,
  resolveComposerSendMode,
  type ComposerSendMode,
} from "@/v4/composer/composerSendMode.js";

export function ComposerSendShortcutRow() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const overrides = settings?.shortcutBindings;
  const mode = useMemo(
    () => resolveComposerSendMode(resolveEffectiveShortcutBindings(overrides)),
    [overrides],
  );
  const modEnterLabel = formatShortcutBindingLabelParts("CmdOrCtrl+Enter").join(" ");
  const label = intl.formatMessage({ id: "chat.sendShortcut.label" });
  const handleChange = useCallback(
    (value: string) => {
      if (value !== "enter" && value !== "modEnter" && value !== "enterMultilineMod") return;
      void runSettingsSave({
        formatMessage: intl.formatMessage,
        operation: () => update({
          shortcutBindings: buildComposerSendModeOverrides(overrides, value),
          composerModEnterForMultiline: value === "enterMultilineMod",
        }),
      });
    },
    [intl, overrides, update],
  );
  const options: ReadonlyArray<{ value: ComposerSendMode; text: string }> = [
    { value: "enter", text: intl.formatMessage({ id: "chat.sendShortcut.enter" }) },
    {
      value: "modEnter",
      text: intl.formatMessage({ id: "chat.sendShortcut.modEnter" }, { keys: modEnterLabel }),
    },
    {
      value: "enterMultilineMod",
      text: intl.formatMessage({ id: "chat.sendShortcut.enterMultilineMod" }, { keys: modEnterLabel }),
    },
    ...(mode === "custom"
      ? [{ value: "custom" as const, text: intl.formatMessage({ id: "chat.sendShortcut.custom" }) }]
      : []),
  ];
  return (
    <SettingsRow
      label={label}
      description={intl.formatMessage({ id: "chat.sendShortcut.description" })}
      control={
        <Select value={mode} onValueChange={handleChange}>
          <SelectTrigger
            size="lg"
            className="w-full min-w-0 justify-between"
            aria-label={label}
            data-testid="settings-send-shortcut"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem
                key={option.value}
                value={option.value}
                disabled={option.value === "custom"}
              >
                {option.text}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );
}
