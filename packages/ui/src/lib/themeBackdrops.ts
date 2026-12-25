// Built-in and seasonal color theme workspace stage backdrops.
// Every ColorThemeId resolves a dedicated light and dark scalable panoramic SVG (theme previews use it) via static
// `new URL(..., import.meta.url)` literals so Vite bundles and fingerprints every asset cleanly. The workspace stage
// draws it for every named theme except Clean, which stays a flat canvas.
import type { ColorThemeId, ThemeAppearance } from "@orvlet/shared/color-themes";

export type NamedColorThemeId = Exclude<ColorThemeId, "custom">;

export interface ThemeStageBackdropPair {
  readonly light: string;
  readonly dark: string;
}

export const THEME_STAGE_BACKDROPS: Record<NamedColorThemeId, ThemeStageBackdropPair> = {
  clean: {
    light: new URL("../assets/backgrounds/themes/clean-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/clean-dark.svg", import.meta.url).href,
  },
  odyssey: {
    light: new URL("../assets/backgrounds/themes/odyssey-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/odyssey-dark.svg", import.meta.url).href,
  },
  default: {
    light: new URL("../assets/backgrounds/themes/default-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/default-dark.svg", import.meta.url).href,
  },
  slate: {
    light: new URL("../assets/backgrounds/themes/slate-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/slate-dark.svg", import.meta.url).href,
  },
  paper: {
    light: new URL("../assets/backgrounds/themes/paper-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/paper-dark.svg", import.meta.url).href,
  },
  forest: {
    light: new URL("../assets/backgrounds/themes/forest-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/forest-dark.svg", import.meta.url).href,
  },
  midnight: {
    light: new URL("../assets/backgrounds/themes/midnight-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/midnight-dark.svg", import.meta.url).href,
  },
  dusk: {
    light: new URL("../assets/backgrounds/themes/dusk-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/dusk-dark.svg", import.meta.url).href,
  },
  ocean: {
    light: new URL("../assets/backgrounds/themes/ocean-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/ocean-dark.svg", import.meta.url).href,
  },
  "high-contrast": {
    light: new URL("../assets/backgrounds/themes/high-contrast-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/high-contrast-dark.svg", import.meta.url).href,
  },
  blueberry: {
    light: new URL("../assets/backgrounds/themes/blueberry-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/blueberry-dark.svg", import.meta.url).href,
  },
  cappuccino: {
    light: new URL("../assets/backgrounds/themes/cappuccino-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/cappuccino-dark.svg", import.meta.url).href,
  },
  moonlight: {
    light: new URL("../assets/backgrounds/themes/moonlight-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/moonlight-dark.svg", import.meta.url).href,
  },
  skyline: {
    light: new URL("../assets/backgrounds/themes/skyline-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/skyline-dark.svg", import.meta.url).href,
  },
  catalog: {
    light: new URL("../assets/backgrounds/themes/catalog-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/catalog-dark.svg", import.meta.url).href,
  },
  "water-bearer": {
    light: new URL("../assets/backgrounds/themes/water-bearer-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/water-bearer-dark.svg", import.meta.url).href,
  },
  graphite: {
    light: new URL("../assets/backgrounds/themes/graphite-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/graphite-dark.svg", import.meta.url).href,
  },
  sage: {
    light: new URL("../assets/backgrounds/themes/sage-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/sage-dark.svg", import.meta.url).href,
  },
  amber: {
    light: new URL("../assets/backgrounds/themes/amber-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/amber-dark.svg", import.meta.url).href,
  },
  terracotta: {
    light: new URL("../assets/backgrounds/themes/terracotta-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/terracotta-dark.svg", import.meta.url).href,
  },
  "tokyo-ink": {
    light: new URL("../assets/backgrounds/themes/tokyo-ink-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/tokyo-ink-dark.svg", import.meta.url).href,
  },
  "nordic-frost": {
    light: new URL("../assets/backgrounds/themes/nordic-frost-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/nordic-frost-dark.svg", import.meta.url).href,
  },
  "retro-groove": {
    light: new URL("../assets/backgrounds/themes/retro-groove-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/retro-groove-dark.svg", import.meta.url).href,
  },
  "velvet-rose": {
    light: new URL("../assets/backgrounds/themes/velvet-rose-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/velvet-rose-dark.svg", import.meta.url).href,
  },
  "pastel-mocha": {
    light: new URL("../assets/backgrounds/themes/pastel-mocha-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/pastel-mocha-dark.svg", import.meta.url).href,
  },
  "moss-paper": {
    light: new URL("../assets/backgrounds/themes/moss-paper-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/moss-paper-dark.svg", import.meta.url).href,
  },
  "mirage-gold": {
    light: new URL("../assets/backgrounds/themes/mirage-gold-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/mirage-gold-dark.svg", import.meta.url).href,
  },
  "vampire-plum": {
    light: new URL("../assets/backgrounds/themes/vampire-plum-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/vampire-plum-dark.svg", import.meta.url).href,
  },
  "solstice-teal": {
    light: new URL("../assets/backgrounds/themes/solstice-teal-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/solstice-teal-dark.svg", import.meta.url).href,
  },
  "obsidian-citrus": {
    light: new URL("../assets/backgrounds/themes/obsidian-citrus-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/obsidian-citrus-dark.svg", import.meta.url).href,
  },
  "neon-twilight": {
    light: new URL("../assets/backgrounds/themes/neon-twilight-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/neon-twilight-dark.svg", import.meta.url).href,
  },
  "studio-graphite": {
    light: new URL("../assets/backgrounds/themes/studio-graphite-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/studio-graphite-dark.svg", import.meta.url).href,
  },
  "mint-obsidian": {
    light: new URL("../assets/backgrounds/themes/mint-obsidian-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/mint-obsidian-dark.svg", import.meta.url).href,
  },
  "charcoal-apricot": {
    light: new URL("../assets/backgrounds/themes/charcoal-apricot-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/charcoal-apricot-dark.svg", import.meta.url).href,
  },
  "inky-paper": {
    light: new URL("../assets/backgrounds/themes/inky-paper-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/inky-paper-dark.svg", import.meta.url).href,
  },
  "wave-indigo": {
    light: new URL("../assets/backgrounds/themes/wave-indigo-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/wave-indigo-dark.svg", import.meta.url).href,
  },
  spring: {
    light: new URL("../assets/backgrounds/themes/spring-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/spring-dark.svg", import.meta.url).href,
  },
  summer: {
    light: new URL("../assets/backgrounds/themes/summer-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/summer-dark.svg", import.meta.url).href,
  },
  autumn: {
    light: new URL("../assets/backgrounds/themes/autumn-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/autumn-dark.svg", import.meta.url).href,
  },
  winter: {
    light: new URL("../assets/backgrounds/themes/winter-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/winter-dark.svg", import.meta.url).href,
  },
  halloween: {
    light: new URL("../assets/backgrounds/themes/halloween-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/halloween-dark.svg", import.meta.url).href,
  },
  "winter-holidays": {
    light: new URL("../assets/backgrounds/themes/winter-holidays-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/winter-holidays-dark.svg", import.meta.url).href,
  },
  "new-year": {
    light: new URL("../assets/backgrounds/themes/new-year-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/new-year-dark.svg", import.meta.url).href,
  },
  valentines: {
    light: new URL("../assets/backgrounds/themes/valentines-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/valentines-dark.svg", import.meta.url).href,
  },
  "lunar-new-year": {
    light: new URL("../assets/backgrounds/themes/lunar-new-year-light.svg", import.meta.url).href,
    dark: new URL("../assets/backgrounds/themes/lunar-new-year-dark.svg", import.meta.url).href,
  },
};

export function resolveThemeStageBackdropUrl(
  themeId: ColorThemeId | string | null | undefined,
  appearance: ThemeAppearance,
): string {
  const key = (themeId && themeId in THEME_STAGE_BACKDROPS ? themeId : "clean") as NamedColorThemeId;
  const variant = appearance === "light" ? "light" : "dark";
  return THEME_STAGE_BACKDROPS[key][variant];
}

export interface ThemeBackdropRoot {
  getAttribute(name: string): string | null;
  style: {
    setProperty(name: string, value: string): void;
  };
}

export function syncThemeStageBackdrop(
  root: ThemeBackdropRoot,
  themeId: ColorThemeId | string | null | undefined,
  appearance: ThemeAppearance,
): void {
  // Clean (the default) and anything that falls back to it (custom themes, unknown ids) draw no backdrop, so the
  // default first screen is a flat canvas (DESIGN.md "Theme Modes"). Other named themes keep their SVG.
  if (!hasDrawnStageBackdrop(themeId)) {
    root.style.setProperty("--theme-stage-backdrop", "none");
    return;
  }
  const url = resolveThemeStageBackdropUrl(themeId, appearance);
  root.style.setProperty("--theme-stage-backdrop", `url("${url.replaceAll('"', "%22")}")`);
}

/** True when the workspace stage draws this theme's panoramic SVG; false for Clean and ids that fall back to it. */
export function hasDrawnStageBackdrop(themeId: ColorThemeId | string | null | undefined): boolean {
  return Boolean(themeId && themeId !== "clean" && themeId in THEME_STAGE_BACKDROPS);
}
