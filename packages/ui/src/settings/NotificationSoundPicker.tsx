// Per-event sound choice of Settings → General → Notifications (specs/app-ui-refresh-2026-10.md
// §12): Default, Classic or None, a system sound or an imported audio file, with a Play preview.
import { useState } from "react";
import { PlayIcon } from "lucide-react";
import {
  planNotificationSound,
  type NotificationSoundChoice,
  type NotificationSoundOption,
} from "@orvlet/shared/notification-sounds";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useNotificationSoundOptions } from "@/hooks/useNotificationSoundOptions.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { previewBundledNotificationSound } from "@/lib/taskNotificationSound.js";
import { logger } from "@/logger.js";

const IMPORT_VALUE = "__import__";

export function NotificationSoundPicker({
  eventLabel,
  value,
  disabled,
  testId,
  options,
  onChange,
}: {
  eventLabel: string;
  value: NotificationSoundChoice;
  disabled: boolean;
  testId: string;
  options: ReturnType<typeof useNotificationSoundOptions>;
  onChange: (choice: NotificationSoundChoice) => void;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const [busy, setBusy] = useState(false);
  const known = new Map<string, NotificationSoundOption>(
    [...options.system, ...options.imported].map((option) => [option.choice, option]),
  );
  const plan = planNotificationSound(value);
  const label = (choice: NotificationSoundChoice): string =>
    choice === "default" || choice === "classic" || choice === "none"
      ? t(`settings.notifications.sound.${choice}`)
      : (known.get(choice)?.label ?? t("settings.notifications.sound.unavailable"));

  const preview = async () => {
    setBusy(true);
    try {
      if (plan.kind === "bundled") await previewBundledNotificationSound(plan.sound);
      else if (plan.kind !== "none") await options.previewNative(value);
    } catch (error) {
      logger.warn("[notifications] sound preview failed", error);
    } finally {
      setBusy(false);
    }
  };

  const select = async (next: string) => {
    if (next !== IMPORT_VALUE) {
      onChange(next as NotificationSoundChoice);
      return;
    }
    setBusy(true);
    try {
      const imported = await options.importFile();
      if (imported) onChange(imported);
    } catch (error) {
      logger.warn("[notifications] importing a sound failed", error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <Select value={value} disabled={disabled || busy} onValueChange={(next) => void select(next)}>
        <SelectTrigger
          size="default"
          aria-label={intl.formatMessage({ id: "settings.notifications.soundChoiceFor" }, { event: eventLabel })}
          className="min-w-0 flex-1 justify-between"
          data-testid={testId}
        >
          <SelectValue>{label(value)}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {(["default", "classic", "none"] as const).map((choice) => (
            <SelectItem key={choice} value={choice}>
              {label(choice)}
            </SelectItem>
          ))}
          {options.system.length > 0 ? (
            <>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel>{t("settings.notifications.sound.systemGroup")}</SelectLabel>
                {options.system.map((option) => (
                  <SelectItem key={option.choice} value={option.choice}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </>
          ) : null}
          {options.imported.length > 0 ? (
            <>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel>{t("settings.notifications.sound.importedGroup")}</SelectLabel>
                {options.imported.map((option) => (
                  <SelectItem key={option.choice} value={option.choice}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </>
          ) : null}
          {options.native ? (
            <>
              <SelectSeparator />
              <SelectItem value={IMPORT_VALUE} data-testid="settings-notification-sound-import">
                {t("settings.notifications.sound.import")}
              </SelectItem>
            </>
          ) : null}
        </SelectContent>
      </Select>
      <Button
        type="button"
        size="default"
        variant="outline"
        disabled={disabled || busy || plan.kind === "none"}
        title={intl.formatMessage({ id: "settings.notifications.sound.preview" }, { event: eventLabel })}
        aria-label={intl.formatMessage({ id: "settings.notifications.sound.preview" }, { event: eventLabel })}
        data-testid={`${testId}-preview`}
        onClick={() => void preview()}
      >
        <PlayIcon className="size-3.5" aria-hidden="true" />
        <span>Preview</span>
      </Button>
    </div>
  );
}
