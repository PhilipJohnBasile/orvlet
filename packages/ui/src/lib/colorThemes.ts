// Applies a color theme (specs/themes.md) as inline CSS variables on the root element. The names
// set last are remembered in an attribute so switching themes removes exactly those variables.
import {
  codeThemeCssVariables,
  resolveThemeTokens,
  themeCssVariables,
  type ThemeAppearance,
} from "@orvlet/shared/color-themes";
import {
  effectiveCodeTheme,
  effectiveColorTheme,
  type AppearancePreferences,
  type ResolvedCodeThemeSelection,
} from "@orvlet/shared/appearance-preferences";

const APPLIED_ATTRIBUTE = "data-color-theme-vars";
const CODE_APPLIED_ATTRIBUTE = "data-code-theme-vars";

export interface ThemeRoot {
  style: { setProperty(name: string, value: string): void; removeProperty(name: string): void };
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getAttribute(name: string): string | null;
}

export function applyColorTheme(variables: Record<string, string>, root: ThemeRoot): void {
  applyScopedVariables(variables, root, APPLIED_ATTRIBUTE);
}

/** Applies the resolved `--code-*` CSS variables on the root element for App + Code Mix-and-Match. */
export function applyCodeTheme(variables: Record<string, string>, root: ThemeRoot): void {
  applyScopedVariables(variables, root, CODE_APPLIED_ATTRIBUTE);
}

function applyScopedVariables(variables: Record<string, string>, root: ThemeRoot, attribute: string): void {
  const previous = (root.getAttribute(attribute) ?? "").split(",").filter(Boolean);
  for (const name of previous) {
    if (!(name in variables)) root.style.removeProperty(name);
  }
  const names = Object.keys(variables);
  for (const name of names) root.style.setProperty(name, variables[name]!);
  if (names.length > 0) root.setAttribute(attribute, names.join(","));
  else root.removeAttribute(attribute);
}

/** Resolves the active Code theme selection and its `--code-*` CSS variables. */
export function codeThemeVariables(
  preferences: Pick<
    AppearancePreferences,
    "colorTheme" | "customTheme" | "slotThemes" | "autoSeasonalThemes" | "codeTheme" | "codeThemeAppearance"
  >,
  appearance: ThemeAppearance,
  increasedContrast: boolean,
  now: Date = new Date(),
): { selection: ResolvedCodeThemeSelection; variables: Record<string, string> } {
  const selection = effectiveCodeTheme(
    preferences,
    { appearance, level: increasedContrast ? "high" : "default" },
    now,
  );
  const tokens = resolveThemeTokens(selection.themeId, preferences.customTheme, selection.appearance);
  const variables = codeThemeCssVariables(tokens, selection.appearance, {
    independent: selection.isIndependent,
  });
  return { selection, variables };
}

/** The inline variables for the chosen theme in the resolved appearance. */
export function colorThemeVariables(
  preferences: Pick<AppearancePreferences, "colorTheme" | "customTheme" | "accent" | "slotThemes" | "autoSeasonalThemes">,
  appearance: ThemeAppearance,
  increasedContrast: boolean,
  now: Date = new Date(),
): Record<string, string> {
  // A theme configured for this slot (appearance x contrast level) wins over the chosen family.
  const colorTheme = effectiveColorTheme(
    preferences,
    { appearance, level: increasedContrast ? "high" : "default" },
    now,
  );
  const tokens = resolveThemeTokens(colorTheme, preferences.customTheme, appearance);
  return themeCssVariables(tokens, {
    accentActive: preferences.accent !== "default",
    // High contrast already provides AAA tokens; omitting them under increased contrast would downgrade it.
    increasedContrast: increasedContrast && colorTheme !== "high-contrast",
  });
}

/** The appearance the root element currently shows (classes and `data-theme-appearance` are set by `applyTheme`). */
export function currentThemeAppearance(root: {
  classList: { contains(name: string): boolean };
  getAttribute?: (name: string) => string | null;
}): ThemeAppearance {
  if (root.classList.contains("theme-orvlet-dim") || root.getAttribute?.("data-theme-appearance") === "dim") {
    return "dim";
  }
  return root.classList.contains("dark") || root.classList.contains("theme-orvlet-dark") ? "dark" : "light";
}
