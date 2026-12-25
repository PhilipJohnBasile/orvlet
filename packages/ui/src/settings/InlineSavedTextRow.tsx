import type { ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { settingsSaveFailureText, useSettingsTextDraft } from "@/settings/settingsTextDraft.js";

/**
 * A text setting edited locally and saved explicitly (button or Enter), laid out as one settings row:
 * label and description, then the field with its Save button directly beside it. Same behavior as
 * `SavedTextSettingRow`: a clean field follows the stored value on refresh. A failed save
 * keeps the draft and shows its reason under the field (specs/settings-structure.md, "Saving settings").
 */
export function InlineSavedTextRow({
  label,
  description,
  value,
  placeholder,
  normalize = (draft) => draft.trim(),
  onSave,
  inputClassName = "font-mono",
  footer,
  validate,
}: {
  label: string;
  description: ReactNode;
  value: string;
  placeholder?: string;
  normalize?: (draft: string) => string;
  onSave: (value: string) => Promise<void>;
  inputClassName?: string;
  /** Optional secondary content under the field, such as a current-value note. */
  footer?: ReactNode;
  /** A reason the normalized draft cannot be saved; shown under the field and the Save button stays off. */
  validate?: (normalized: string) => string | null;
}) {
  const { intl } = useOrvletIntl();
  const { draft, fieldRef, onChange, onKeyDown, onBlur, isDirty, invalid, saveError, save } = useSettingsTextDraft({
    value,
    normalize,
    ...(validate ? { validate } : {}),
    onSave,
    describeError: (error) => settingsSaveFailureText(error, intl.formatMessage),
  });

  return (
    <div className="border-t border-border px-4 py-3 first:border-t-0">
      <div className="min-w-0">
        <div className="text-ui-base font-medium text-foreground">{label}</div>
        {description ? (
          <div className="mt-1 text-ui-base leading-6 text-foreground-subtle">{description}</div>
        ) : null}
      </div>
      <div className="mt-3 flex min-w-0 items-center gap-2">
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
        <Button type="button" size="lg" variant="outline" disabled={!isDirty || invalid !== null} onClick={() => void save()}>
          {intl.formatMessage({ id: "settings.dataBaseDirSave" })}
        </Button>
      </div>
      {isDirty && invalid ? (
        <p className="mt-2 text-ui-sm text-destructive" role="alert">
          {invalid}
        </p>
      ) : saveError ? (
        <p className="mt-2 text-ui-sm text-destructive" role="alert">
          {saveError}
        </p>
      ) : null}
      {footer ? <div className="mt-2">{footer}</div> : null}
    </div>
  );
}
