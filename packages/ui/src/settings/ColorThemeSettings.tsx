// Settings → Appearance → Color theme (specs/themes.md): built-in themes, a user theme file with a live
// preview and contrast warnings. Only the preview changes while editing; Apply theme changes the app.
import { ThemeInspectorControls } from "@/settings/ThemeInspectorControls.js";
import { resolveThemeStageBackdropUrl } from "@/lib/themeBackdrops.js";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { FileInput, Search, TriangleAlert } from "lucide-react";
import {
  BUILT_IN_COLOR_THEMES,
  USER_THEME_MAX_BYTES,
  parseUserThemeFile,
  type ColorThemeId,
  type ThemeAppearance,
} from "@orvlet/shared/color-themes";
import { SEASONAL_THEME_IDS } from "@orvlet/shared/seasonal-themes";
import {
  JETBRAINS_THEME_MAX_BYTES,
  JETBRAINS_UI_THEME_MAX_BYTES,
  NOVA_THEME_MAX_BYTES,
  VS_CODE_THEME_MAX_BYTES,
  translateJetBrainsThemeFile,
  translateJetBrainsUiThemeFile,
  translateNovaThemeFile,
  translateVsCodeThemeFile,
  type CrossEditorThemeTranslation,
} from "@orvlet/shared/cross-editor-translation";
import {
  describeThemeSlot,
  effectiveColorTheme,
  normalizeAppearancePreferences,
  resolveThemeSlot,
  type AppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { ColorThemeGallery, EXAMPLE_USER_THEME_JSON } from "@/settings/ColorThemeGallery.js";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { writeAppearancePatch } from "@/settings/appearanceWrites.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { currentThemeAppearance } from "@/lib/colorThemes.js";
import { readLocalFileText } from "@/lib/readLocalFileText.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { OpenVsxThemeSearch } from "@/settings/OpenVsxThemeSearch.js";
import { ThemeShareControls } from "@/settings/ThemeShareControls.js";
import { ThemeImportReport } from "@/settings/ThemeImportReport.js";
import { SeasonalThemeRow } from "@/settings/SeasonalThemeRow.js";
import { ThemeSlotRows, themeLabel } from "@/settings/ThemeSlotRows.js";
import { CustomThemeCssControls } from "@/settings/CustomThemeCssControls.js";
import { CodeThemeSettings } from "@/settings/CodeThemeSettings.js";
import { themeOverrideSource } from "@/lib/themeCatalog.js";
import { CustomThemeDraftPreview } from "@/settings/CustomThemeDraftPreview.js";
import { usePluginThemes } from "@/settings/usePluginThemes.js";

/** Follows the root element's light/dim/dark class, so the preview updates when the appearance changes. */
function subscribeRootClass(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme-appearance"] });
  return () => observer.disconnect();
}

function readPrefersMoreContrast(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-contrast: more)").matches
    : false;
}

function readRootAppearance(): ThemeAppearance {
  return typeof document === "undefined" ? "light" : currentThemeAppearance(document.documentElement);
}

export function ColorThemeSettings({
  pluginThemeWorkspace = null,
  hideThemeSelect = false,
}: { pluginThemeWorkspace?: { workspacePath: string; workspaceIdentity?: string } | null; hideThemeSelect?: boolean } = {}) {
  const { settings, update } = useSettings();
  const platform = usePlatform();
  const files = useOptionalBaseWorkspaceServices()?.fileService ?? null;
  const pluginManagement = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  const [openVsxShown, setOpenVsxShown] = useState(false);
  const pluginThemes = usePluginThemes(pluginThemeWorkspace);
  const preferences = normalizeAppearancePreferences(settings?.appearancePreferences);
  const [draftText, setDraftText] = useState(() =>
    preferences.customTheme ? JSON.stringify(preferences.customTheme, null, 2) : EXAMPLE_USER_THEME_JSON,
  );
  const [error, setError] = useState<string | null>(null);
  const [themeImport, setThemeImport] = useState<CrossEditorThemeTranslation | null>(null);

  const save = useCallback(
    (patch: Partial<AppearancePreferences>) => {
      // Applied now so the change is visible before the settings round trip completes; writes are merged and ordered.
      void writeAppearancePatch(preferences, patch, {
        apply: (stored) => {
          storeAppearancePreferences(stored);
          applyAppearancePreferences(stored);
        },
        persist: (stored) => update({ appearancePreferences: stored }),
        onError: (saveError) => logger.warn("[appearance] could not save the color theme", saveError),
      });
    },
    [preferences, update],
  );

  const parsed = useMemo(() => parseUserThemeFile(draftText), [draftText]);
  const appearance = useSyncExternalStore(subscribeRootClass, readRootAppearance, () => "light" as const);
  const currentSlot = resolveThemeSlot(
    appearance,
    preferences.contrast,
    { prefersDark: appearance === "dark", prefersMoreContrast: readPrefersMoreContrast() },
  );
  const loadFile = async () => {
    setError(null);
    if (!files) {
      setError("Loading a theme file needs the local Host's file access.");
      return;
    }
    const path = await platform.selectFile();
    if (!path) return;
    try {
      setThemeImport(null);
      setDraftText(await readLocalFileText(files, path, USER_THEME_MAX_BYTES));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    }
  };

  // Cross-editor import (specs/cross-editor-compatibility.md): a local VS Code/Cursor theme JSON,
  // JetBrains .icls scheme or .theme.json UI theme, or Nova theme CSS file is translated into the
  // draft for review; nothing is fetched and nothing applies before Apply.
  const importCrossEditorTheme = async (kind: "vscode" | "jetbrains" | "jetbrains-ui" | "nova") => {
    setError(null);
    if (!files) {
      setError("Importing a theme file needs the local Host's file access.");
      return;
    }
    const path = await platform.selectFile();
    if (!path) return;
    try {
      const maxBytes =
        kind === "jetbrains"
          ? JETBRAINS_THEME_MAX_BYTES
          : kind === "jetbrains-ui"
            ? JETBRAINS_UI_THEME_MAX_BYTES
            : kind === "nova"
              ? NOVA_THEME_MAX_BYTES
              : VS_CODE_THEME_MAX_BYTES;
      const text = await readLocalFileText(files, path, maxBytes);
      const fileLabel = path.split(/[\\/]/).pop() ?? path;
      const result =
        kind === "jetbrains"
          ? translateJetBrainsThemeFile(text, { fileLabel })
          : kind === "jetbrains-ui"
            ? translateJetBrainsUiThemeFile(text, { fileLabel })
            : kind === "nova"
              ? translateNovaThemeFile(text, { fileLabel })
              : translateVsCodeThemeFile(text, { fileLabel });
      setThemeImport(result);
      if (result.theme) {
        setDraftText(JSON.stringify(result.theme, null, 2));
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    }
  };

  const options: ColorThemeId[] = [...BUILT_IN_COLOR_THEMES, ...SEASONAL_THEME_IDS, ...(preferences.customTheme ? (["custom"] as const) : [])];

  const activeEffectiveTheme = effectiveColorTheme(preferences, currentSlot, new Date());
  const override = themeOverrideSource(preferences, currentSlot);
  const overrideMessage = override
    ? `${override} currently applies ${themeLabel(activeEffectiveTheme, preferences.customTheme)}.`
    : undefined;

  return (
    <SettingsSubsection
      title="Color theme"
      description="Built-in themes and your own theme file change the colors and workspace backdrop of the light, dim, and dark appearances. Text contrast is checked; a warning never blocks applying."
    >
      <SettingsRow
        label="Current on this device"
        description="The mode and contrast in use now. System follows this Mac; Light, Dim, Dark and Contrast above move within the chosen theme."
        control={
          <span className="inline-flex items-center gap-2.5 text-ui-base text-foreground" data-testid="settings-current-theme">
            <img
              src={resolveThemeStageBackdropUrl(activeEffectiveTheme, currentSlot.appearance)}
              alt=""
              aria-hidden="true"
              className="h-6 w-10 shrink-0 rounded-md border border-border object-cover object-bottom"
            />
            <span>
              {describeThemeSlot(currentSlot)} · {themeLabel(activeEffectiveTheme, preferences.customTheme)}
            </span>
          </span>
        }
      />
      {preferences.unavailableThemeId ? (
        <p className="flex items-center gap-1.5 text-ui-sm text-warning" role="alert" data-testid="settings-theme-unavailable">
          <TriangleAlert className="size-3.5 shrink-0" />
          {`The saved theme "${preferences.unavailableThemeId}" is not available in this version, so ${themeLabel(preferences.colorTheme, preferences.customTheme)} is used. Choose a theme to replace it.`}
        </p>
      ) : null}
      <SettingsRow
        label={hideThemeSelect ? "Theme gallery" : "Theme"}
        description="Choose a theme family for Light, Dim, and Dark."
        control={
          hideThemeSelect ? null : (
            <Select
              value={preferences.colorTheme}
              onValueChange={(value) => save({ colorTheme: value as ColorThemeId, publishedThemeId: undefined })}
            >
              <SelectTrigger size="lg" aria-label="Color theme" className="w-64 min-w-0 justify-between" data-testid="settings-color-theme">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {options.map((id) => (
                  <SelectItem key={id} value={id}>
                    <span className="inline-flex items-center gap-2">
                      <img
                        src={resolveThemeStageBackdropUrl(id, currentSlot.appearance)}
                        alt=""
                        aria-hidden="true"
                        className="h-4 w-7 shrink-0 rounded-sm border border-border object-cover object-bottom"
                      />
                      <span>{themeLabel(id, preferences.customTheme)}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )
        }
        detail={
          <ColorThemeGallery
            selectedTheme={preferences.colorTheme}
            appearance={currentSlot.appearance}
            overrideMessage={overrideMessage}
            onSelect={(id) => save({ colorTheme: id, publishedThemeId: undefined })}
          />
        }
      />
      <SeasonalThemeRow preferences={preferences} onSave={save} />
      <CodeThemeSettings embedded />
      <ThemeSlotRows themes={options} preferences={preferences} onSave={save} />
      <div className="flex flex-col gap-2 border-t border-border px-1 py-3" data-testid="settings-custom-theme">
        <div className="flex flex-col gap-2">
          <span className="text-ui-base font-medium text-foreground">Your theme file</span>
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["vscode", "Import VS Code / Cursor theme…", "settings-custom-theme-import-vscode"],
                ["jetbrains", "Import JetBrains (.icls)…", "settings-custom-theme-import-jetbrains"],
                ["jetbrains-ui", "Import JetBrains UI theme (.theme.json)…", "settings-custom-theme-import-jetbrains-ui"],
                ["nova", "Import Nova theme…", "settings-custom-theme-import-nova"],
              ] as const
            ).map(([kind, label, testId]) => (
              <Button key={kind} type="button" size="sm" variant="outline" onClick={() => void importCrossEditorTheme(kind)} data-testid={testId}>
                <FileInput className="size-4" />
                {label}
              </Button>
            ))}
            <Button type="button" size="sm" variant="outline" onClick={() => setOpenVsxShown((shown) => !shown)} data-testid="settings-custom-theme-open-vsx">
              <Search className="size-4" />
              Find on Open VSX…
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => void loadFile()} data-testid="settings-custom-theme-load">
              <FileInput className="size-4" />
              Load theme file…
            </Button>
          </div>
        </div>
        <p className="text-ui-sm text-foreground-subtle">
          JSON with a name and token colors for light, dim, and/or dark (when dim is omitted, Orvlet derives a legible
          dim palette automatically). Token names are the theme color tokens without
          "--color-" (background, foreground, card, border, primary…); values are #hex, rgb(), rgba(), hsl() or hsla(). A
          VS Code or Cursor theme file, a JetBrains .icls color scheme or .theme.json UI theme, or a Nova theme CSS file can be imported
          instead: the colors Orvlet can use are translated into this format for review, and anything without an
          Orvlet equivalent is listed below the import.
        </p>
        <ThemeShareControls parsed={parsed} onImport={(theme) => { setThemeImport(null); setError(null); setDraftText(JSON.stringify(theme, null, 2)); }} />
        {openVsxShown ? (
          <OpenVsxThemeSearch
            service={pluginManagement}
            onTranslated={(result) => {
              setError(null);
              setThemeImport(result);
              if (result.theme) setDraftText(JSON.stringify(result.theme, null, 2));
            }}
          />
        ) : null}
        {themeImport ? <ThemeImportReport translation={themeImport} /> : null}
        {pluginThemes.length > 0 ? (
          <div className="flex flex-col gap-1" data-testid="settings-plugin-themes">
            <span className="text-ui-sm font-medium text-foreground">From plugins</span>
            <ul className="flex flex-col gap-1">
              {pluginThemes.map((entry) => (
                <li key={`${entry.pluginId}:${entry.file}`} className="flex items-center justify-between gap-2 text-ui-sm">
                  <span className="min-w-0 truncate">
                    <span className="text-foreground">{entry.theme?.name ?? entry.file}</span>
                    <span className="text-foreground-subtle"> · {entry.pluginName}</span>
                    {entry.error ? <span className="text-destructive"> · {entry.error}</span> : null}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={!entry.theme}
                    onClick={() => {
                      if (!entry.theme) return;
                      setThemeImport(null);
                      setError(null);
                      setDraftText(JSON.stringify(entry.theme, null, 2));
                    }}
                  >
                    Preview
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <ThemeInspectorControls draftText={draftText} appearance={appearance} onDraftChange={(text) => { setThemeImport(null); setDraftText(text); }} />
        <Textarea
          aria-label="Theme JSON"
          data-testid="settings-custom-theme-json"
          className="min-h-40 font-mono text-ui-sm"
          value={draftText}
          onChange={(event) => {
            setThemeImport(null);
            setDraftText(event.target.value);
          }}
        />
        {!parsed.ok ? <p className="text-ui-base text-destructive">{parsed.error}</p> : null}
        {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
        {parsed.ok && (!themeImport || themeImport.theme) ? (
          <CustomThemeDraftPreview theme={parsed.theme} appearance={appearance} increasedContrast={currentSlot.level === "high"} />
        ) : null}
        <div className="flex justify-end">
          <Button type="button" size="sm" disabled={!parsed.ok || Boolean(themeImport && !themeImport.theme)} data-testid="settings-custom-theme-apply" onClick={() => { if (parsed.ok) save({ colorTheme: "custom", customTheme: parsed.theme, publishedThemeId: undefined }); }}>
            Apply theme
          </Button>
        </div>
      </div>
      <CustomThemeCssControls preferences={preferences} onSave={save} />
    </SettingsSubsection>
  );
}
