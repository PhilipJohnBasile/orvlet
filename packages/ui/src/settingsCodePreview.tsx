import type { Theme } from "@/useTheme.js";
import { useCompletionSettingsFocus } from "@/lib/completionSettingsNavigation.js";
import { useEffect, useState, type ReactNode } from "react";
import { MinusIcon, PlusIcon } from "lucide-react";
import { resolveBinaryTheme } from "@/useTheme.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Switch } from "@/components/ui/switch.js";
import {
  getThemeOptionLabel,
  SettingsGroupCard,
  SettingsRow,
  ThemePreviewCard,
  ThemeSelect,
} from "@/settings/SettingsPageParts.js";
import { getCodePreviewTheme } from "@/lib/codePreviewPreferences.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { CodePreviewSettings } from "@/store/index.js";
import { THEME_MODES } from "@/settings/settingsPageConfig.js";
import { MAX_UI_FONT_SIZE_PX, MIN_UI_FONT_SIZE_PX } from "@/lib/uiFontSize.js";
import { AppearancePreferencesGroup } from "@/settings/AppearancePreferencesGroup.js";
import { LayoutPresetsGroup } from "@/settings/LayoutPresetsGroup.js";
import { PlacesBasemapSettings } from "@/settings/PlacesBasemapSettings.js";
import { ColorThemeSettings } from "@/settings/ColorThemeSettings.js";
import { ColorThemeQuickRow } from "@/settings/ColorThemeQuickRow.js";
import { CodeThemeSettings } from "@/settings/CodeThemeSettings.js";
import { FileEditorSettingsGroup } from "@/settings/FileEditorSettingsGroup.js";
import { LanguageServerSettingsGroup } from "@/settings/LanguageServerSettingsGroup.js";
import { SettingsSegmentedTabs } from "@/settings/SettingsSegmentedTabs.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

/** The interface or code text size stepper; Appearance and Essentials share it. */
export function FontSizeInput({
  value,
  min,
  max,
  ariaLabel,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  ariaLabel: string;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);

  const applyValue = (nextRaw: number) => {
    const nextValue = Math.min(max, Math.max(min, Math.round(nextRaw)));
    setDraft(String(nextValue));
    if (nextValue !== value) {
      onChange(nextValue);
    }
  };

  const commit = () => {
    const parsed = draft.trim() === "" ? Number.NaN : Number(draft);
    const nextValue = Number.isFinite(parsed)
      ? Math.min(max, Math.max(min, Math.round(parsed)))
      : value;
    setDraft(String(nextValue));
    if (nextValue !== value) {
      onChange(nextValue);
    }
  };

  return (
    <div
      data-slot="stepper-control"
      className="inline-flex h-7 items-center gap-0.5 rounded-lg border border-input-border bg-input p-0.5"
    >
      <button
        type="button"
        aria-label={`Decrease ${ariaLabel}`}
        disabled={value <= min}
        onClick={() => applyValue(value - 1)}
        className="relative flex size-6 items-center justify-center rounded-md text-foreground transition-colors hover:bg-hover focus-visible:z-10 focus-visible:bg-hover disabled:pointer-events-none disabled:text-foreground-subtlest/60"
      >
        <MinusIcon className="size-3.5 stroke-[2.25]" aria-hidden="true" />
      </button>
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
      <div className="flex h-full items-center justify-center pl-2 pr-2.5">
        <input
          type="number"
          role="spinbutton"
          inputMode="numeric"
          min={min}
          max={max}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={value}
          step={1}
          value={draft}
          aria-label={ariaLabel}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              event.preventDefault();
              setDraft(String(value));
            }
          }}
          className="relative w-[2.4ch] rounded-sm bg-transparent text-center text-ui-base tabular-nums text-foreground focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <span aria-hidden="true" className="ml-0.5 text-ui-sm text-foreground-subtle">
          px
        </span>
      </div>
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
      <button
        type="button"
        aria-label={`Increase ${ariaLabel}`}
        disabled={value >= max}
        onClick={() => applyValue(value + 1)}
        className="relative flex size-6 items-center justify-center rounded-md text-foreground transition-colors hover:bg-hover focus-visible:z-10 focus-visible:bg-hover disabled:pointer-events-none disabled:text-foreground-subtlest/60"
      >
        <PlusIcon className="size-3.5 stroke-[2.25]" aria-hidden="true" />
      </button>
    </div>
  );
}

type AppearanceTab = "interface" | "conversation" | "code" | "editor";

/** Appearance is split into sub-tabs so one page never stacks eight unrelated groups. */
const APPEARANCE_TABS: readonly { value: AppearanceTab; label: string }[] = [
  { value: "interface", label: "Interface" },
  { value: "conversation", label: "Conversation" },
  { value: "code", label: "Code themes" },
  { value: "editor", label: "File editor" },
];

export function AppearanceSectionContent({
  codePreviewSettings,
  setCodePreviewSettings,
  theme,
  setTheme,
  preferDimForSystemDark = false,
  setPreferDimForSystemDark,
  uiFontSizePx,
  setUiFontSizePx,
  pluginThemeWorkspace,
  children,
}: {
  /** The local project whose plugins' color themes Appearance lists (specs/plugin-sources.md). */
  pluginThemeWorkspace?: { workspacePath: string; workspaceIdentity?: string } | null;
  codePreviewSettings: CodePreviewSettings;
  setCodePreviewSettings: (settings: Partial<CodePreviewSettings>) => void;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  preferDimForSystemDark?: boolean;
  setPreferDimForSystemDark?: (enabled: boolean) => void;
  uiFontSizePx: number;
  setUiFontSizePx: (fontSizePx: number) => void;
  /** Extra groups rendered after the interface group, such as Conversation. */
  children?: ReactNode;
}) {
  const { intl } = useOrvletIntl();
  const activePreviewMode = resolveBinaryTheme(theme, { preferDimForSystemDark });
  const [tab, setTab] = useState<AppearanceTab>(() => {
    const state = useCompletionSettingsFocus.getState();
    return state.pending || state.target !== null ? "editor" : "interface";
  });

  const focusCompletions = useCompletionSettingsFocus((state) => state.pending);
  const focusTarget = useCompletionSettingsFocus((state) => state.target);
  useEffect(() => {
    if (!focusCompletions && !focusTarget) return;
    if (tab !== "editor") {
      setTab("editor");
      return;
    }
    const elementId =
      focusTarget === "language-servers"
        ? "file-editor-language-servers"
        : "file-editor-ai-completions";
    const element = document.getElementById(elementId);
    element?.scrollIntoView?.({ block: "nearest" });
    element?.focus();
    useCompletionSettingsFocus.setState({ pending: false, target: null });
  }, [focusCompletions, focusTarget, tab]);

  const tabs = (
    <SettingsSegmentedTabs
      variant="flat"
      items={APPEARANCE_TABS}
      value={tab}
      onValueChange={setTab}
    />
  );

  return (
    <>
      {tabs}
      {tab === "interface" ? (
      <>
      <SettingsSubsection
        title={intl.formatMessage({ id: "settings.appearance.interfaceTitle" })}
        description="Choose the app appearance, theme palette, and base interface text size."
      >
            <SettingsRow
              label={intl.formatMessage({ id: "settings.themeMode" })}
              description={intl.formatMessage({
                id: "settings.themeModeDescription",
              })}
              control={
                <SegmentedControl
                  value={theme}
                  onValueChange={(value) => setTheme(value as Theme)}
                  label={intl.formatMessage({ id: "settings.themeMode" })}
                  options={THEME_MODES.map(({ mode }) => ({
                    value: mode,
                    label: intl.formatMessage({ id: `settings.themeMode.${mode}` }),
                  }))}
                />
              }
            />
            {setPreferDimForSystemDark ? (
              <SettingsRow
                label={intl.formatMessage({ id: "settings.preferDimForSystemDark" })}
                description={
                  theme !== "system"
                    ? "Available when App appearance is set to System."
                    : intl.formatMessage({
                        id: "settings.preferDimForSystemDarkDescription",
                      })
                }
                disabled={theme !== "system"}
                control={
                  <Switch
                    checked={preferDimForSystemDark}
                    disabled={theme !== "system"}
                    aria-label={intl.formatMessage({ id: "settings.preferDimForSystemDark" })}
                    data-testid="settings-prefer-dim-for-system-dark"
                    onCheckedChange={setPreferDimForSystemDark}
                  />
                }
              />
            ) : null}
            <ColorThemeQuickRow />
            <SettingsRow
              label={intl.formatMessage({ id: "settings.uiFontSize" })}
              description={intl.formatMessage({
                id: "settings.uiFontSizeDescription",
              })}
              control={
                <FontSizeInput
                  min={MIN_UI_FONT_SIZE_PX}
                  max={MAX_UI_FONT_SIZE_PX}
                  value={uiFontSizePx}
                  onChange={setUiFontSizePx}
                  ariaLabel={intl.formatMessage({ id: "settings.uiFontSize" })}
                />
              }
            />
      </SettingsSubsection>

      <AppearancePreferencesGroup group="interface" />

      <LayoutPresetsGroup />

      <PlacesBasemapSettings />

      <ColorThemeSettings pluginThemeWorkspace={pluginThemeWorkspace ?? null} hideThemeSelect />
      </>
      ) : null}

      {tab === "conversation" ? (
        <>
          {children}
          <AppearancePreferencesGroup group="conversation" />
        </>
      ) : null}

      {tab === "code" ? (
      <>
        <CodeThemeSettings />

        <div className="min-w-0 space-y-3">
          <div>
            <h2 className="text-ui-lg font-medium text-foreground">
              {intl.formatMessage({ id: "settings.appearance.codeTitle" })}
            </h2>
            <p className="mt-1 max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
              {intl.formatMessage({
                id: "settings.appearance.codeDescription",
              })}
            </p>
          </div>
          <SettingsGroupCard>
              <SettingsRow
                label={intl.formatMessage({ id: "settings.lightTheme" })}
                description={intl.formatMessage({
                  id: "settings.lightThemeDescription",
                })}
                control={
                  <ThemeSelect
                    value={codePreviewSettings.lightTheme}
                    onValueChange={(value) => setCodePreviewSettings({ lightTheme: value })}
                  />
                }
              />
              <SettingsRow
                label={intl.formatMessage({ id: "settings.darkTheme" })}
                description={intl.formatMessage({
                  id: "settings.darkThemeDescription",
                })}
                control={
                  <ThemeSelect
                    value={codePreviewSettings.darkTheme}
                    onValueChange={(value) => setCodePreviewSettings({ darkTheme: value })}
                  />
                }
              />
              <SettingsRow
                label={intl.formatMessage({ id: "settings.showLineNumbers" })}
                description={intl.formatMessage({
                  id: "settings.showLineNumbersDescription",
                })}
                control={
                  <Switch
                    checked={codePreviewSettings.showLineNumbers}
                    aria-label={intl.formatMessage({ id: "settings.showLineNumbers" })}
                    onCheckedChange={(checked) =>
                      setCodePreviewSettings({ showLineNumbers: checked })
                    }
                  />
                }
              />
              <SettingsRow
                label={intl.formatMessage({ id: "settings.wrapLongLines" })}
                description={intl.formatMessage({
                  id: "settings.wrapLongLinesDescription",
                })}
                control={
                  <Switch
                    checked={codePreviewSettings.wrapLongLines}
                    aria-label={intl.formatMessage({ id: "settings.wrapLongLines" })}
                    onCheckedChange={(checked) =>
                      setCodePreviewSettings({ wrapLongLines: checked })
                    }
                  />
                }
              />
              <SettingsRow
                label={intl.formatMessage({ id: "settings.fontSize" })}
                description={intl.formatMessage({
                  id: "settings.fontSizeDescription",
                })}
                control={
                  <FontSizeInput
                    min={12}
                    max={20}
                    value={codePreviewSettings.fontSizePx}
                    onChange={(fontSizePx) => setCodePreviewSettings({ fontSizePx })}
                    ariaLabel={intl.formatMessage({ id: "settings.fontSize" })}
                  />
                }
              />
          </SettingsGroupCard>
        </div>

        <div className="min-w-0 space-y-3">
          <div>
            <h2 className="text-ui-lg font-medium text-foreground">
              {intl.formatMessage({ id: "settings.previewSectionTitle" })}
            </h2>
            <p className="mt-1 max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
              {intl.formatMessage({ id: "settings.previewDescription" })}
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <ThemePreviewCard
              mode="light"
              title={intl.formatMessage({ id: "settings.previewLight" })}
              themeName={getThemeOptionLabel(codePreviewSettings.lightTheme)}
              theme={getCodePreviewTheme("light", codePreviewSettings)}
              isActive={activePreviewMode === "light"}
              showLineNumbers={codePreviewSettings.showLineNumbers}
              wrapLongLines={codePreviewSettings.wrapLongLines}
              fontSizePx={codePreviewSettings.fontSizePx}
            />
            <ThemePreviewCard
              mode="dark"
              title={intl.formatMessage({ id: "settings.previewDark" })}
              themeName={getThemeOptionLabel(codePreviewSettings.darkTheme)}
              theme={getCodePreviewTheme("dark", codePreviewSettings)}
              isActive={activePreviewMode === "dark"}
              showLineNumbers={codePreviewSettings.showLineNumbers}
              wrapLongLines={codePreviewSettings.wrapLongLines}
              fontSizePx={codePreviewSettings.fontSizePx}
            />
          </div>
        </div>
      </>
      ) : null}

      {tab === "editor" ? (
        <>
          <FileEditorSettingsGroup workspace={pluginThemeWorkspace ?? null} />
          <LanguageServerSettingsGroup />
        </>
      ) : null}
    </>
  );
}
