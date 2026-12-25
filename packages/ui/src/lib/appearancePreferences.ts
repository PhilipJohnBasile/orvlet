// Applies appearance preferences as root attributes and CSS variables (DESIGN.md, "Appearance
// preferences"). The value is mirrored in localStorage so the first frame uses it.
import {
  codeFontStack,
  effectiveColorTheme,
  normalizeAppearancePreferences,
  resolveAppearance,
  type AppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { setPresentationMode } from "./presentationMode.js";
import { getSafeLocalStorage } from "./browserEnvironment.js";
import {
  applyCodeTheme,
  applyColorTheme,
  codeThemeVariables,
  colorThemeVariables,
  currentThemeAppearance,
} from "./colorThemes.js";
import { applyCustomThemeCss } from "./customThemeCssRuntime.js";
import { syncThemeStageBackdrop } from "./themeBackdrops.js";
import {
  applyBootThemeRecord,
  isBootThemeRecordMatchingAppearance,
  readBootThemeRecord,
  refreshBootThemeRecord,
} from "./bootTheme.js";
import {
  applyTheme,
  DEFAULT_THEME_PREFERENCE,
  readStoredPreferDimForSystemDark,
  readStoredThemePreference,
  resolveTheme,
} from "@/useTheme.js";

export const APPEARANCE_STORAGE_KEY = "orvlet-appearance";

function matches(query: string): boolean {
  try {
    return typeof window !== "undefined" && window.matchMedia?.(query).matches === true;
  } catch {
    return false;
  }
}

export function readStoredAppearancePreferences(): AppearancePreferences | null {
  try {
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    return raw ? normalizeAppearancePreferences(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

let lastWritten: { at: number; preferences: AppearancePreferences } | null = null;

/**
 * The preferences a change should build on. A change made a moment ago may not have come back through the settings
 * round trip yet; building the next change on the stale props would drop it (two quick changes, the second erasing the first).
 */
export function appearanceBase(fromProps: AppearancePreferences): AppearancePreferences {
  return lastWritten && Date.now() - lastWritten.at < 5_000 ? lastWritten.preferences : fromProps;
}

export function storeAppearancePreferences(preferences: AppearancePreferences): void {
  lastWritten = { at: Date.now(), preferences };
  try {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // localStorage unavailable: settings still hold the value.
  }
}

export function applyAppearancePreferences(
  preferences: AppearancePreferences,
  root: HTMLElement = document.documentElement,
): void {
  const resolved = resolveAppearance(preferences, {
    prefersMoreContrast: matches("(prefers-contrast: more)"),
    prefersReducedMotion: matches("(prefers-reduced-motion: reduce)"),
  });
  if (resolved.fontSans) root.style.setProperty("--font-sans", resolved.fontSans);
  else root.style.removeProperty("--font-sans");
  if (resolved.fontMono) root.style.setProperty("--font-mono", resolved.fontMono);
  else root.style.removeProperty("--font-mono");
  if (resolved.accent === "default") root.removeAttribute("data-accent");
  else root.setAttribute("data-accent", resolved.accent);
  if (resolved.increasedContrast) root.setAttribute("data-contrast", "more");
  else root.removeAttribute("data-contrast");
  if (resolved.reduceMotion) root.setAttribute("data-reduce-motion", "reduce");
  else root.removeAttribute("data-reduce-motion");
  // Transcript width (specs/task-quick-actions.md §6); medium keeps the built-in widths.
  if (preferences.transcriptWidth === "medium") root.removeAttribute("data-transcript-width");
  else root.setAttribute("data-transcript-width", preferences.transcriptWidth);
  // Prose width (specs/app-ui-refresh-2026-10.md §2); full keeps the previous layout.
  if (preferences.proseWidth === "readable") root.setAttribute("data-prose-width", "readable");
  else root.removeAttribute("data-prose-width");
  // Assistant reply size (specs/t3-community-requests.md); absent follows the interface font.
  if (preferences.assistantFontSize !== undefined) {
    root.setAttribute("data-assistant-font-size", "custom");
    root.style.setProperty("--assistant-font-size", `${preferences.assistantFontSize}px`);
  } else {
    root.removeAttribute("data-assistant-font-size");
    root.style.removeProperty("--assistant-font-size");
  }
  // Full-width composer, compact sidebar rows and ignored-file reveal (specs/t3-community-requests.md).
  if (preferences.fullWidthComposer === true) root.setAttribute("data-full-width-composer", "on");
  else root.removeAttribute("data-full-width-composer");
  if (preferences.compactSidebarRows === true) root.setAttribute("data-compact-sidebar-rows", "on");
  else root.removeAttribute("data-compact-sidebar-rows");
  if (preferences.showIgnoredFiles === true) root.setAttribute("data-show-ignored-files", "on");
  else root.removeAttribute("data-show-ignored-files");
  // Row 3150: panel animation, prompt and terminal fonts, code wrapping and font smoothing.
  if (preferences.panelAnimationMs !== undefined) {
    root.setAttribute("data-panel-animation", "custom");
    root.style.setProperty("--panel-animation-ms", `${preferences.panelAnimationMs}ms`);
  } else {
    root.removeAttribute("data-panel-animation");
    root.style.removeProperty("--panel-animation-ms");
  }
  if (preferences.promptFont === "code") root.setAttribute("data-prompt-font", "code");
  else root.removeAttribute("data-prompt-font");
  const terminalFont = codeFontStack(preferences.terminalFont ?? "system");
  if (terminalFont) root.style.setProperty("--font-terminal", terminalFont);
  else root.style.removeProperty("--font-terminal");
  if (preferences.codeLigatures === false) root.setAttribute("data-code-ligatures", "off");
  else root.removeAttribute("data-code-ligatures");
  if (preferences.codeWordWrap === true) root.setAttribute("data-code-wrap", "on");
  else if (preferences.codeWordWrap === false) root.setAttribute("data-code-wrap", "off");
  else root.removeAttribute("data-code-wrap");
  if (preferences.fontSmoothing) root.setAttribute("data-font-smoothing", preferences.fontSmoothing);
  else root.removeAttribute("data-font-smoothing");
  if (preferences.surfaceStyle === "glass") root.setAttribute("data-surface-style", "glass");
  else root.removeAttribute("data-surface-style");
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("orvlet:appearance-applied"));
  // Presentation mode (§1): the attribute is for styling; text redaction reads the store.
  if (preferences.presentationMode === "on") root.setAttribute("data-presentation-mode", "on");
  else root.removeAttribute("data-presentation-mode");
  setPresentationMode(preferences.presentationMode === "on");
  // Color theme (specs/themes.md) for the appearance the root shows now. Resolve once with one
  // timestamp so `data-color-theme`, the stage backdrop, the CSS variables, and the boot record agree.
  const now = new Date();
  const appearance = currentThemeAppearance(root);
  const effectiveTheme = effectiveColorTheme(
    preferences,
    {
      appearance,
      level: resolved.increasedContrast ? "high" : "default",
    },
    now,
  );
  root.setAttribute("data-color-theme", effectiveTheme);
  syncThemeStageBackdrop(root, effectiveTheme, appearance);
  applyColorTheme(
    colorThemeVariables(preferences, appearance, resolved.increasedContrast, now),
    root,
  );
  // Independent or app-matched Code theme (specs/themes.md, "App + Code theme Mix-and-Match").
  const resolvedCode = codeThemeVariables(preferences, appearance, resolved.increasedContrast, now);
  root.setAttribute("data-code-theme", resolvedCode.selection.themeId);
  root.setAttribute("data-code-appearance", resolvedCode.selection.appearance);
  if (resolvedCode.selection.isIndependent) root.setAttribute("data-code-theme-independent", "true");
  else root.removeAttribute("data-code-theme-independent");
  applyCodeTheme(resolvedCode.variables, root);
  applyCustomThemeCss(preferences.customThemeCss, root.ownerDocument);
  // Keep the pre-paint boot record current so the next launch shows this theme on frame one.
  refreshBootThemeRecord(root, safeBootStorage());
}

function safeBootStorage() {
  return getSafeLocalStorage();
}

/**
 * Paint the current theme before React's first render: the stored boot record when one
 * exists (the common case after any previous launch), else compute it from the mirrored
 * theme/appearance values. Call before createRoot.
 */
export function applyBootTheme(root: HTMLElement = document.documentElement): void {
  const storedTheme = readStoredThemePreference() ?? DEFAULT_THEME_PREFERENCE;
  const preferDimForSystemDark = readStoredPreferDimForSystemDark();
  const expectedAppearance = resolveTheme(storedTheme, { preferDimForSystemDark });
  const record = readBootThemeRecord(safeBootStorage());
  if (record && isBootThemeRecordMatchingAppearance(record, expectedAppearance)) {
    applyBootThemeRecord(root, record);
    syncThemeStageBackdrop(root, root.getAttribute("data-color-theme"), currentThemeAppearance(root));
    return;
  }
  applyTheme(storedTheme, { preferDimForSystemDark });
  const preferences = readStoredAppearancePreferences();
  if (preferences) applyAppearancePreferences(preferences, root);
  else syncThemeStageBackdrop(root, "clean", currentThemeAppearance(root));
}

/** Re-applies when the system contrast or motion preference changes. Returns an unsubscribe. */
export function watchSystemAppearance(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const queries = ["(prefers-contrast: more)", "(prefers-reduced-motion: reduce)"].map((query) =>
    window.matchMedia(query),
  );
  for (const query of queries) query.addEventListener?.("change", onChange);
  // Light/dark switches toggle the root's classes; the color theme follows (specs/themes.md). Only
  // the class attribute is observed, which applying preferences never changes.
  const observer =
    typeof MutationObserver === "function" && typeof document !== "undefined"
      ? new MutationObserver(() => onChange())
      : null;
  observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme-appearance"] });
  return () => {
    for (const query of queries) query.removeEventListener?.("change", onChange);
    observer?.disconnect();
  };
}
