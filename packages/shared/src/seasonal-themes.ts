/**
 * Seasonal and holiday theme ids and the local-date rules that pick one
 * (specs/themes.md, "Seasonal and holiday themes"). Pure: no IO, no network —
 * the Lunar New Year dates come from the built-in table below.
 */

export const SEASONAL_THEME_IDS = [
  "spring",
  "summer",
  "autumn",
  "winter",
  "halloween",
  "winter-holidays",
  "new-year",
  "valentines",
  "lunar-new-year",
] as const;

export type SeasonalThemeId = (typeof SEASONAL_THEME_IDS)[number];

/** Display names for the seasonal themes, in `SEASONAL_THEME_IDS` order. */
export const SEASONAL_THEME_NAMES: Record<SeasonalThemeId, string> = {
  spring: "Spring",
  summer: "Summer",
  autumn: "Autumn",
  winter: "Winter",
  halloween: "Halloween",
  "winter-holidays": "Winter holidays",
  "new-year": "New Year",
  valentines: "Valentine's Day",
  "lunar-new-year": "Lunar New Year",
};

/**
 * Lunar New Year per year as `MM-DD`, built in for 2026-2040. Outside this
 * table no Lunar New Year theme is selected automatically (the manual theme
 * still exists).
 */
export const LUNAR_NEW_YEAR_DATES: Readonly<Record<number, string>> = {
  2026: "02-17",
  2027: "02-06",
  2028: "01-26",
  2029: "02-13",
  2030: "02-03",
  2031: "01-23",
  2032: "02-11",
  2033: "02-01",
  2034: "02-19",
  2035: "02-08",
  2036: "01-28",
  2037: "02-15",
  2038: "02-04",
  2039: "01-24",
  2040: "02-12",
};

const MS_PER_DAY = 86_400_000;

/** The theme for the local calendar date of `now` (specs/themes.md, "Date rules"). */
export function seasonalThemeForDate(now: Date): SeasonalThemeId {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const day = now.getDate();

  // Holidays win over seasons. Lunar New Year overlaps the Valentine window:
  // Lunar wins the overlap except February 14, which stays Valentine's Day.
  if (month === 2 && day === 14) return "valentines";
  if (inLunarWindow(year, month, day)) return "lunar-new-year";
  if (month === 2 && day >= 10 && day <= 13) return "valentines"; // Feb 10-13 (14 handled above)
  if (month === 10 && day >= 24) return "halloween"; // Oct 24-31
  if (month === 12 && day >= 15 && day <= 28) return "winter-holidays"; // Dec 15-28
  if ((month === 12 && day >= 29) || (month === 1 && day <= 3)) return "new-year"; // Dec 29 - Jan 3

  // Otherwise the season by month, northern hemisphere.
  if (month >= 3 && month <= 5) return "spring";
  if (month >= 6 && month <= 8) return "summer";
  if (month >= 9 && month <= 11) return "autumn";
  return "winter"; // Dec, Jan, Feb outside the holiday windows
}

/**
 * Whether `month`/`day` of `year` falls in the Lunar New Year window:
 * three days before through six days after the tabled day. UTC day numbers
 * keep the comparison free of DST shifts; the window never crosses a year.
 */
function inLunarWindow(year: number, month: number, day: number): boolean {
  const entry = LUNAR_NEW_YEAR_DATES[year];
  if (!entry) return false; // outside the table: no automatic Lunar New Year
  const [lunarMonth, lunarDay] = entry.split("-").map(Number);
  if (lunarMonth === undefined || lunarDay === undefined) return false;
  const lunar = Date.UTC(year, lunarMonth - 1, lunarDay);
  const today = Date.UTC(year, month - 1, day);
  return today >= lunar - 3 * MS_PER_DAY && today <= lunar + 6 * MS_PER_DAY;
}
