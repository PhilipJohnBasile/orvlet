import type { ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { settingsSaveFailureText, useSettingsTextDraft } from "@/settings/settingsTextDraft.js";

/** A titled group of rows inside one settings page, matching the Appearance page's group headings. */
export function SettingsSubsection({
  title,
  description,
  separated = false,
  level = "h2",
  children,
}: {
  title: string;
  description?: ReactNode;
  separated?: boolean;
  /** Use `"h3"` when nested under a parent `h2` section (e.g. Secrets inside Privacy & data). */
  level?: "h2" | "h3";
  children: ReactNode;
}) {
  return (
    <div className={cn("min-w-0", level === "h3" ? "space-y-2.5" : "space-y-3", separated && "border-t border-border pt-5")}>
      <div>
        {level === "h3" ? (
          <h3 className="text-ui-base font-semibold text-foreground">{title}</h3>
        ) : (
          <h2 className="text-ui-lg font-medium text-foreground">{title}</h2>
        )}
        {description ? (
          <p className="mt-1 max-w-[38rem] text-ui-sm leading-5 text-foreground-subtle">{description}</p>
        ) : null}
      </div>
      <SettingsGroupCard>{children}</SettingsGroupCard>
    </div>
  );
}

export function SwitchRow({
  label,
  description,
  checked,
  disabled,
  testId,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  testId?: string;
  onChange: (checked: boolean) => void | Promise<void>;
}) {
  return (
    <SettingsRow
      label={label}
      description={description}
      controlLayout="compact"
      disabled={disabled}
      control={
        <Switch
          aria-label={label}
          checked={checked}
          disabled={disabled}
          data-testid={testId}
          onCheckedChange={(next) => {
            void onChange(next);
          }}
        />
      }
    />
  );
}

/**
 * A text setting that is edited locally and saved explicitly (button or Enter). A clean field follows the
 * stored value while unsaved edits stay in place during a refresh.
 */
export function SavedTextSettingRow({
  label,
  description,
  value,
  placeholder,
  normalize = (draft) => draft.trim(),
  onSave,
  inputClassName = "font-mono",
}: {
  label: string;
  description: string;
  value: string;
  placeholder?: string;
  normalize?: (draft: string) => string;
  onSave: (value: string) => Promise<void>;
  inputClassName?: string;
}) {
  const { intl } = useOrvletIntl();
  const { draft, fieldRef, onChange, onKeyDown, onBlur, isDirty, saveError, save } = useSettingsTextDraft({
    value,
    normalize,
    onSave,
    describeError: (error) => settingsSaveFailureText(error, intl.formatMessage),
  });

  return (
    <SettingsRow
      label={label}
      description={description}
      controlLayout="stacked"
      control={
        // The field takes the row's width and its Save button sits right beside it; a failed save's reason sits below.
        <div className="flex w-full min-w-0 flex-col gap-2">
          <div className="flex w-full min-w-0 items-center gap-2">
            <Input
              size="lg"
              ref={fieldRef}
              value={draft}
              aria-label={label}
              placeholder={placeholder}
              onChange={(event) => onChange(event.currentTarget.value)}
              onKeyDown={onKeyDown}
              onBlur={onBlur}
              className={`min-w-0 flex-1 ${inputClassName}`}
            />
            <Button type="button" size="lg" disabled={!isDirty} onClick={() => void save()}>
              {intl.formatMessage({ id: "settings.dataBaseDirSave" })}
            </Button>
          </div>
          {saveError ? (
            <p className="text-ui-sm text-destructive" role="alert">
              {saveError}
            </p>
          ) : null}
        </div>
      }
    />
  );
}
