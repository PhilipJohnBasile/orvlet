// Seasonal and holiday color themes (specs/themes.md, "Seasonal and holiday themes"): the nine
// extra `colorTheme` values, built from the palettes in color-themes-seasonal-palettes-{a,b}.ts.
// They are not part of `BUILT_IN_COLOR_THEMES` (that list and its order are pinned).
import type { ThemeTokens } from "./color-themes-tokens.js";
import {
  autumnDark,
  autumnLight,
  springDark,
  springLight,
  summerDark,
  summerLight,
  winterDark,
  winterLight,
} from "./color-themes-seasonal-palettes-a.js";
import {
  halloweenDark,
  halloweenLight,
  lunarNewYearDark,
  lunarNewYearLight,
  newYearDark,
  newYearLight,
  valentinesDark,
  valentinesLight,
  winterHolidaysDark,
  winterHolidaysLight,
} from "./color-themes-seasonal-palettes-b.js";
import {
  autumnDim,
  halloweenDim,
  lunarNewYearDim,
  newYearDim,
  springDim,
  summerDim,
  valentinesDim,
  winterDim,
  winterHolidaysDim,
} from "./color-themes-seasonal-palettes-dim.js";
import { SEASONAL_THEME_NAMES, type SeasonalThemeId } from "./seasonal-themes.js";

/**
 * The shape `ColorThemeDefinition` has for a seasonal id (defined structurally here instead of
 * importing it, so this file stays outside the color-themes import cycle ratchet).
 */
type SeasonalThemeDefinition = {
  id: SeasonalThemeId;
  name: string;
  light: ThemeTokens;
  dim: ThemeTokens;
  dark: ThemeTokens;
};

/** Full token maps in all three appearances, one entry per `SEASONAL_THEME_IDS` id. */
export const SEASONAL_THEME_DEFINITIONS: Record<SeasonalThemeId, SeasonalThemeDefinition> = {
  spring: { id: "spring", name: SEASONAL_THEME_NAMES.spring, light: springLight, dim: springDim, dark: springDark },
  summer: { id: "summer", name: SEASONAL_THEME_NAMES.summer, light: summerLight, dim: summerDim, dark: summerDark },
  autumn: { id: "autumn", name: SEASONAL_THEME_NAMES.autumn, light: autumnLight, dim: autumnDim, dark: autumnDark },
  winter: { id: "winter", name: SEASONAL_THEME_NAMES.winter, light: winterLight, dim: winterDim, dark: winterDark },
  halloween: { id: "halloween", name: SEASONAL_THEME_NAMES.halloween, light: halloweenLight, dim: halloweenDim, dark: halloweenDark },
  "winter-holidays": { id: "winter-holidays", name: SEASONAL_THEME_NAMES["winter-holidays"], light: winterHolidaysLight, dim: winterHolidaysDim, dark: winterHolidaysDark },
  "new-year": { id: "new-year", name: SEASONAL_THEME_NAMES["new-year"], light: newYearLight, dim: newYearDim, dark: newYearDark },
  valentines: { id: "valentines", name: SEASONAL_THEME_NAMES.valentines, light: valentinesLight, dim: valentinesDim, dark: valentinesDark },
  "lunar-new-year": { id: "lunar-new-year", name: SEASONAL_THEME_NAMES["lunar-new-year"], light: lunarNewYearLight, dim: lunarNewYearDim, dark: lunarNewYearDark },
};
