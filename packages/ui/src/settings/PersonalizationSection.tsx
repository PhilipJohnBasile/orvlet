// Settings → Personalization (specs/personalization.md): "About you" and "Response style", stored in
// local settings and added to the context of every new or resumed session.
import { useEffect, useMemo, useState } from "react";
import {
  composePersonalizationInstructions,
  PERSONALIZATION_TEXT_MAX_CHARS,
  TID_SETTINGS_PERSONALIZATION_ABOUT,
  TID_SETTINGS_PERSONALIZATION_CUSTOM,
  TID_SETTINGS_PERSONALIZATION_SAVE,
  TID_SETTINGS_PERSONALIZATION_STYLE,
  type AppSettings,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { AlwaysInstructionsSettings, OutputStyleSettings } from "@/settings/OutputStyleAndAlwaysSettings.js";
import { TasteProfileSettings } from "@/settings/TasteProfileSettings.js";
import { StudyCalibrationSettings } from "@/settings/StudyCalibrationSettings.js";

type Personalization = NonNullable<AppSettings["personalization"]>;
type ResponseStyle = NonNullable<Personalization["responseStyle"]>;
const RESPONSE_STYLES: ResponseStyle[] = ["default", "concise", "detailed", "custom"];

export function PersonalizationSection() {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const { settings, update } = useSettings();
  const stored = settings?.personalization;
  const [aboutYou, setAboutYou] = useState("");
  const [responseStyle, setResponseStyle] = useState<ResponseStyle>("default");
  const [customInstructions, setCustomInstructions] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setAboutYou(stored?.aboutYou ?? "");
    setResponseStyle(stored?.responseStyle ?? "default");
    setCustomInstructions(stored?.customInstructions ?? "");
  }, [stored?.aboutYou, stored?.responseStyle, stored?.customInstructions]);

  const draft: Personalization = useMemo(
    () => ({ aboutYou, responseStyle, customInstructions }),
    [aboutYou, responseStyle, customInstructions],
  );
  const dirty =
    aboutYou !== (stored?.aboutYou ?? "") ||
    responseStyle !== (stored?.responseStyle ?? "default") ||
    customInstructions !== (stored?.customInstructions ?? "");
  const preview = composePersonalizationInstructions(draft);

  const save = async () => {
    setSaving(true);
    try {
      await update({
        personalization: {
          aboutYou: aboutYou.trim().slice(0, PERSONALIZATION_TEXT_MAX_CHARS),
          responseStyle,
          customInstructions: customInstructions.trim().slice(0, PERSONALIZATION_TEXT_MAX_CHARS),
        },
      });
      toast(t("settings.personalization.saved"));
    } catch (error) {
      logger.warn("[personalization] could not save", error);
      toast(t("settings.personalization.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8">
      <SettingsSubsection
        title={t("settings.personalization.aboutGroup")}
        description={t("settings.personalization.aboutGroupDescription")}
      >
        <div className="space-y-2 px-4 py-3">
          <Textarea
            value={aboutYou}
            maxLength={PERSONALIZATION_TEXT_MAX_CHARS}
            rows={5}
            data-testid={TID_SETTINGS_PERSONALIZATION_ABOUT}
            aria-label={t("settings.personalization.aboutYou")}
            placeholder={t("settings.personalization.aboutYouPlaceholder")}
            onChange={(event) => setAboutYou(event.target.value)}
          />
          <div className="text-right text-ui-xs text-foreground-subtlest">
            {`${aboutYou.length} / ${PERSONALIZATION_TEXT_MAX_CHARS}`}
          </div>
        </div>
      </SettingsSubsection>

      <SettingsSubsection
        title={t("settings.personalization.styleGroup")}
        description={t("settings.personalization.styleGroupDescription")}
      >
        <SettingsRow
          label={t("settings.personalization.responseStyle")}
          description={t(`settings.personalization.style.${responseStyle}.description`)}
          control={
            <Select value={responseStyle} onValueChange={(value) => setResponseStyle(value as ResponseStyle)}>
              <SelectTrigger
                size="lg"
                aria-label={t("settings.personalization.responseStyle")}
                className="w-48 min-w-0 justify-between"
                data-testid={TID_SETTINGS_PERSONALIZATION_STYLE}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RESPONSE_STYLES.map((style) => (
                  <SelectItem key={style} value={style}>
                    {t(`settings.personalization.style.${style}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        {responseStyle === "custom" ? (
          <div className="border-t border-border px-4 py-3">
            <Textarea
              value={customInstructions}
              maxLength={PERSONALIZATION_TEXT_MAX_CHARS}
              rows={4}
              data-testid={TID_SETTINGS_PERSONALIZATION_CUSTOM}
              aria-label={t("settings.personalization.customInstructions")}
              placeholder={t("settings.personalization.customInstructionsPlaceholder")}
              onChange={(event) => setCustomInstructions(event.target.value)}
            />
          </div>
        ) : null}
      </SettingsSubsection>

      <SettingsSubsection
        title={t("settings.personalization.previewGroup")}
        description={t("settings.personalization.previewGroupDescription")}
      >
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap px-4 py-3 font-mono text-ui-sm text-foreground-subtle">
          {preview ?? t("settings.personalization.previewEmpty")}
        </pre>
      </SettingsSubsection>

      <div className="flex justify-end">
        <Button
          type="button"
          size="lg"
          data-testid={TID_SETTINGS_PERSONALIZATION_SAVE}
          disabled={!dirty || saving}
          onClick={() => void save()}
        >
          {t("settings.personalization.save")}
        </Button>
      </div>

      <OutputStyleSettings />
      <StudyCalibrationSettings />
      <AlwaysInstructionsSettings />
      <TasteProfileSettings />
    </div>
  );
}
