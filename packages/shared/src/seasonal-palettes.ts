// Seasonal TUI chrome palettes (specs/tui-retro-look.md, "Seasonal and holiday themes"): one
// original palette per theme id for the terminal UI. The date rules live in seasonal-themes.ts;
// the terminal UI's theme/seasonal.ts is the only consumer: it recolours the chrome tokens of
// the retro and classic looks with these values, and never anything under NO_COLOR, the plain
// look or a 16-colour terminal. Pure constants: no IO, no behaviour.
import { autumnTui, springTui, summerTui, winterTui } from "./seasonal-palettes-a.js";
import {
  halloweenTui,
  lunarNewYearTui,
  newYearTui,
  valentinesTui,
  winterHolidaysTui,
} from "./seasonal-palettes-b.js";
import type { SeasonalThemeId } from "./seasonal-themes.js";

/** The recoloured chrome tokens of one appearance (`TuiThemeTokens` fields, plain hex). */
export interface SeasonalTuiModeColors {
  background: string;
  backgroundPanel: string;
  backgroundElement: string;
  backgroundMessageUser: string;
  text: string;
  textMuted: string;
  primary: string;
  accent: string;
  error: string;
  warning: string;
  success: string;
  border: string;
}

/** The status-bar palette; one per theme, shared by light and dark like the built-in looks. */
export interface SeasonalTuiStatus {
  background: string;
  text: string;
  accent: string;
  warning: string;
  muted: string;
}

/**
 * The splash-banner palette of one appearance: `bannerA`→`bannerB` gradient rows, the frame and
 * shadow outline, and the tagline (the rule strip is derived from `shadow` to `bannerB`).
 */
export interface SeasonalTuiBanner {
  bannerA: string;
  bannerB: string;
  frame: string;
  shadow: string;
  tagline: string;
}

export interface SeasonalTuiPalette {
  light: SeasonalTuiModeColors;
  dark: SeasonalTuiModeColors;
  status: SeasonalTuiStatus;
  bannerLight: SeasonalTuiBanner;
  bannerDark: SeasonalTuiBanner;
}

/** One palette per `SEASONAL_THEME_IDS` id. */
export const SEASONAL_TUI_PALETTES: Record<SeasonalThemeId, SeasonalTuiPalette> = {
  spring: springTui,
  summer: summerTui,
  autumn: autumnTui,
  winter: winterTui,
  halloween: halloweenTui,
  "winter-holidays": winterHolidaysTui,
  "new-year": newYearTui,
  valentines: valentinesTui,
  "lunar-new-year": lunarNewYearTui,
};
