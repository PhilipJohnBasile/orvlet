// Settings → Appearance → Fonts and colors (specs/settings-structure.md, DESIGN.md).
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ACCENT_COLORS,
  CODE_FONTS,
  CONTRAST_PREFERENCES,
  INTERFACE_FONTS,
  REDUCE_MOTION_PREFERENCES,
  TRANSCRIPT_WIDTHS,
  PROSE_WIDTHS,
  PRESENTATION_MODES,
  TERMINAL_LOCATIONS,
  INTERACTIVE_ANSWER_MODES,
  MESSAGE_TIME_FORMATS,
  WORKTREE_LIST_MODES,
  normalizeAppearancePreferences,
  type AppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import {
  BACKGROUND_IMAGE_DEFAULT_OPACITY,
  normalizeBackgroundImage,
  type BackgroundImagePreference,
} from "@orvlet/shared/appearance-background";
import { TID_SETTINGS_APPEARANCE_CONTROL, testId } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  BACKGROUND_IMAGE_MAX_BYTES,
  backgroundThemeColors,
  bytesFromBase64,
  imageMimeTypeFromPath,
  resolveBackgroundOpacityForTheme,
  sampleBackgroundImage,
  type SampledBackgroundImage,
} from "@/lib/appBackground.js";
import { writeAppearancePatch } from "@/settings/appearanceWrites.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { currentThemeAppearance } from "@/lib/colorThemes.js";
import { logger } from "@/logger.js";
import { ChatLayoutAppearanceSettings } from "@/settings/ChatLayoutAppearanceSettings.js";
import { DisplayDetailAppearanceSettings } from "@/settings/DisplayDetailAppearanceSettings.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { TaskDetailsRowsSettings } from "@/settings/TaskDetailsRowsSettings.js";
import { useLocalFonts } from "@/hooks/useLocalFonts.js";
import { OpenWeightFontGallery } from "@/settings/OpenWeightFontGallery.js";
import { appearanceFontOptions } from "@/settings/appearanceFontOptions.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

const FIELD_OPTIONS = {
  interfaceFont: INTERFACE_FONTS,
  codeFont: CODE_FONTS,
  accent: ACCENT_COLORS,
  contrast: CONTRAST_PREFERENCES,
  reduceMotion: REDUCE_MOTION_PREFERENCES,
  transcriptWidth: TRANSCRIPT_WIDTHS,
  proseWidth: PROSE_WIDTHS,
  presentationMode: PRESENTATION_MODES,
  defaultTerminalLocation: TERMINAL_LOCATIONS,
  interactiveAnswers: INTERACTIVE_ANSWER_MODES,
  messageTimeFormat: MESSAGE_TIME_FORMATS,
  worktreeList: WORKTREE_LIST_MODES,
} satisfies Partial<Record<keyof AppearancePreferences, readonly string[]>>;
type Field = keyof typeof FIELD_OPTIONS;

const INTERFACE_FIELDS: readonly Field[] = ["interfaceFont", "codeFont", "accent", "contrast", "reduceMotion", "presentationMode", "defaultTerminalLocation"];
const CONVERSATION_FIELDS: readonly Field[] = ["transcriptWidth", "proseWidth", "interactiveAnswers", "messageTimeFormat", "worktreeList"];
const FIELDS: readonly Field[] = [...INTERFACE_FIELDS, ...CONVERSATION_FIELDS];

/** Swatch colors for the accent menu (light theme values; see appearance-preferences.css). */
const ACCENT_SWATCHES: Record<string, string> = {
  // "Default" is the theme's own accent (council round 1): the swatch shows the effective color, not ink.
  default: "var(--color-primary)",
  blue: "#0a63d6",
  purple: "#7a3fd1",
  green: "#16753a",
  orange: "#b54a00",
  pink: "#c0266d",
};

const SEGMENTED_FIELDS = new Set<Field>(["contrast", "reduceMotion", "transcriptWidth", "proseWidth", "defaultTerminalLocation"]);

export function AppearancePreferencesGroup({ group = "all" }: { group?: "all" | "interface" | "conversation" } = {}) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const { settings, update } = useSettings();
  const platform = usePlatform();
  const localFaces = useLocalFonts();
  const files = useOptionalBaseWorkspaceServices()?.fileService ?? null;
  const preferences = useMemo(
    () => normalizeAppearancePreferences(settings?.appearancePreferences),
    [settings?.appearancePreferences],
  );
  const currentBackground = preferences.backgroundImage;
  const [requestedOpacity, setRequestedOpacity] = useState(
    currentBackground?.opacity ?? BACKGROUND_IMAGE_DEFAULT_OPACITY,
  );
  const [sample, setSample] = useState<SampledBackgroundImage | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    setRequestedOpacity(currentBackground?.opacity ?? BACKGROUND_IMAGE_DEFAULT_OPACITY);
  }, [currentBackground?.path, currentBackground?.opacity]);

  // Sampling is only needed to show and describe the contrast-safe value; the app-wide layer does
  // its own read so the settings page can be closed without losing the background.
  useEffect(() => {
    if (!currentBackground || !files) {
      setSample(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const mimeType = imageMimeTypeFromPath(currentBackground.path);
        if (!mimeType) return;
        const preview = await files.readBinaryPreview({
          path: currentBackground.path,
          maxBytes: BACKGROUND_IMAGE_MAX_BYTES,
        });
        const next = await sampleBackgroundImage(bytesFromBase64(preview.dataBase64), mimeType);
        if (!cancelled) setSample(next);
      } catch (error) {
        if (!cancelled) {
          setSample(null);
          logger.warn("[appearance] could not sample the background image", error);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentBackground?.path, files]);

  const applied = useMemo(() => {
    if (!currentBackground || !sample || typeof document === "undefined") return null;
    const colors = backgroundThemeColors(preferences, currentThemeAppearance(document.documentElement));
    return resolveBackgroundOpacityForTheme(
      { ...currentBackground, opacity: requestedOpacity },
      sample,
      colors,
    );
  }, [currentBackground, preferences, requestedOpacity, sample]);

  // Preview the clamp while the slider moves; the saved value is committed on release.
  useEffect(() => {
    if (!currentBackground || !applied || typeof document === "undefined") return;
    document.documentElement.style.setProperty(
      "--app-background-opacity",
      String(applied.opacity),
    );
  }, [applied, currentBackground]);

  const saveBackground = useCallback(
    (backgroundImage: BackgroundImagePreference | undefined) => {
      void writeAppearancePatch(preferences, { backgroundImage }, {
        apply: (stored) => {
          storeAppearancePreferences(stored);
          applyAppearancePreferences(stored);
        },
        persist: (stored) => update({ appearancePreferences: stored }),
        onError: (error) => logger.warn("[appearance] could not save the background image", error),
      });
    },
    [preferences, update],
  );

  const chooseBackground = async () => {
    setStatus(null);
    if (!files) {
      setStatus(t("settings.appearance.backgroundImage.needsHost"));
      return;
    }
    const path = await platform.selectFile();
    if (!path) return;
    const picked = normalizeBackgroundImage({ path, opacity: requestedOpacity });
    if (!picked) {
      setStatus(t("settings.appearance.backgroundImage.invalid"));
      return;
    }
    setBusy(true);
    try {
      const mimeType = imageMimeTypeFromPath(picked.path);
      if (!mimeType) throw new Error("unsupported image format");
      const preview = await files.readBinaryPreview({
        path: picked.path,
        maxBytes: BACKGROUND_IMAGE_MAX_BYTES,
      });
      const nextSample = await sampleBackgroundImage(
        bytesFromBase64(preview.dataBase64),
        mimeType,
      );
      setSample(nextSample);
      saveBackground(picked);
      const colors = backgroundThemeColors(preferences, currentThemeAppearance(document.documentElement));
      const resolved = resolveBackgroundOpacityForTheme(picked, nextSample, colors);
      if (!resolved.clamped) setStatus(t("settings.appearance.backgroundImage.set"));
    } catch (error) {
      setStatus(
        intl.formatMessage(
          { id: "settings.appearance.backgroundImage.failed" },
          { message: error instanceof Error ? error.message : String(error) },
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  const removeBackground = () => {
    setStatus(null);
    setSample(null);
    saveBackground(undefined);
  };

  const commitOpacity = () => {
    if (!currentBackground) return;
    saveBackground({ ...currentBackground, opacity: requestedOpacity });
  };

  const loweredNotice =
    currentBackground && applied?.clamped
      ? intl.formatMessage(
          { id: "settings.appearance.backgroundImage.lowered" },
          { percent: Math.round(applied.opacity * 100) },
        )
      : null;
  const statusText = status ?? loweredNotice;

  const setField = useCallback(
    (field: Field, value: string) => {
      // Applied now so the change is visible before the settings round trip completes; writes are merged and ordered.
      void writeAppearancePatch(preferences, { [field]: value }, {
        apply: (stored) => {
          storeAppearancePreferences(stored);
          applyAppearancePreferences(stored);
        },
        persist: (stored) => update({ appearancePreferences: stored }),
        onError: (error) => logger.warn("[appearance] could not save appearance preferences", error),
      });
    },
    [preferences, update],
  );

  const activeFields =
    group === "interface"
      ? INTERFACE_FIELDS
      : group === "conversation"
        ? CONVERSATION_FIELDS
        : FIELDS;

  return (
    <>
      <SettingsSubsection
        separated={group === "interface"}
        title={group === "conversation" ? "Conversation layout" : t("settings.appearance.personalTitle")}
        description={
          group === "conversation"
            ? "Reading widths, reply timestamps, and interactive answer placement."
            : t("settings.appearance.personalDescription")
        }
      >
        {activeFields.map((field) => {
          const label = t(`settings.appearance.${field}`);
          const controlTestId = testId(TID_SETTINGS_APPEARANCE_CONTROL, field);
          const optionLabel = (id: string) => t(`settings.appearance.${field}.${id}`);
          const options = field === "interfaceFont" || field === "codeFont"
            ? appearanceFontOptions(FIELD_OPTIONS[field], preferences[field], localFaces, optionLabel)
            : FIELD_OPTIONS[field].map((id) => ({ id, label: optionLabel(id), disabled: false }));
          return (
            <SettingsRow
              key={field}
              label={label}
              description={t(`settings.appearance.${field}.description`)}
              control={
                field === "presentationMode" ? (
                  <Switch
                    checked={preferences.presentationMode === "on"}
                    aria-label={label}
                    data-testid={controlTestId}
                    onCheckedChange={(checked) => setField(field, checked ? "on" : "off")}
                  />
                ) : SEGMENTED_FIELDS.has(field) ? (
                  <SegmentedControl
                    value={preferences[field]}
                    onValueChange={(value) => setField(field, value)}
                    label={label}
                    testId={controlTestId}
                    options={options.map(({ id, label: name }) => ({ value: id, label: name }))}
                  />
                ) : (
                  <Select value={preferences[field]} onValueChange={(value) => setField(field, value)}>
                    <SelectTrigger size="default" aria-label={label} className="w-56 min-w-0 justify-between" data-testid={controlTestId}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {options.map(({ id, label: name, disabled }) => (
                        <SelectItem key={id} value={id} disabled={disabled}>
                          <span className="flex items-center gap-2">
                            {field === "accent" ? (
                              <span aria-hidden className="size-3 rounded-full border border-border" style={{ background: ACCENT_SWATCHES[id] }} />
                            ) : null}
                            {name}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )
              }
            />
          );
        })}
        {group !== "conversation" ? (
          <OpenWeightFontGallery localFaces={localFaces} preferences={preferences} select={setField} />
        ) : null}
      </SettingsSubsection>
      {group !== "interface" ? <ChatLayoutAppearanceSettings preferences={preferences} /> : null}
      {group !== "conversation" ? <DisplayDetailAppearanceSettings preferences={preferences} /> : null}
      {group !== "interface" ? <TaskDetailsRowsSettings preferences={preferences} /> : null}
      {group !== "conversation" ? (
      <SettingsSubsection
        separated
        title={t("settings.appearance.backgroundTitle")}
        description={t("settings.appearance.backgroundDescription")}
      >
        <SettingsRow
          label={t("settings.appearance.backgroundImage")}
          description={t("settings.appearance.backgroundImage.description")}
          control={
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void chooseBackground()}
                disabled={busy}
                data-testid="settings-appearance-background-choose"
              >
                {busy
                  ? t("settings.appearance.backgroundImage.choosing")
                  : currentBackground
                    ? t("settings.appearance.backgroundImage.change")
                    : t("settings.appearance.backgroundImage.choose")}
              </Button>
              {currentBackground ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={removeBackground}
                  data-testid="settings-appearance-background-remove"
                >
                  {t("settings.appearance.backgroundImage.remove")}
                </Button>
              ) : null}
            </div>
          }
        />
        {currentBackground ? (
          <SettingsRow
            label={t("settings.appearance.backgroundOpacity")}
            description={t("settings.appearance.backgroundOpacity.description")}
            control={
              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min={5}
                  max={100}
                  step={1}
                  value={Math.round(requestedOpacity * 100)}
                  aria-label={t("settings.appearance.backgroundOpacity")}
                  data-testid="settings-appearance-background-opacity"
                  className="h-1.5 w-40 cursor-pointer accent-[var(--color-primary)]"
                  onChange={(event) => {
                    setStatus(null);
                    setRequestedOpacity(Number(event.target.value) / 100);
                  }}
                  onPointerUp={commitOpacity}
                  onKeyUp={commitOpacity}
                  onBlur={commitOpacity}
                />
                <span className="w-10 text-right text-ui-base tabular-nums text-foreground">
                  {Math.round((applied?.opacity ?? requestedOpacity) * 100)}%
                </span>
              </div>
            }
          />
        ) : null}
        {statusText ? (
          <p
            role="status"
            data-testid="settings-appearance-background-status"
            className="border-t border-border px-1 py-3 text-ui-sm leading-5 text-foreground-subtle"
          >
            {statusText}
          </p>
        ) : null}
      </SettingsSubsection>
      ) : null}
    </>
  );
}
