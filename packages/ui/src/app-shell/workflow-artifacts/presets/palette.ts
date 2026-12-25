/**
 * Preset chart series color palette and **secondary encoding**.
 *
 * Colors are taken directly from the design system `--color-usage-chart-1..6` (DESIGN.md "Color Usage Rules":
 * use the token, not a literal color value). The tokens are defined for the themes (light / dark / orvlet-light / orvlet-dark),
 * so charts naturally follow the theme, and components need no theme branches.
 *
 * **Why does each series also have a line style?** This 6-color palette fails under color-vision deficiency (protan / deutan) and cannot be split into two groups
 * — the dataviz screenshots of the color board show that the purple↔blue and orange↔red pairs are below the ΔE 8 threshold.
 * The only valid output the spec allows for this situation is the "success-level code": so here each series, in addition to color, has a fixed
 * line type, pattern, and direct labels, so identity is never carried by color alone (DESIGN.md "Use semantic status colors
 * together with readable text, never by color alone" — same spirit). The color board itself is an asset at the repo level.
 */

/** Number of colors = the maximum number of series a chart can show; beyond that, fields are not drawn (better to draw fewer than to cycle colors). */
export const ARTIFACT_CHART_MAX_SERIES = 6;

/** The color of the series at index 2 (references the CSS variable, so theme switching takes effect immediately). */
export function artifactSeriesColorVar(index: number): string {
  return `var(--color-usage-chart-${(index % ARTIFACT_CHART_MAX_SERIES) + 1})`;
}

const SERIES_DASH: readonly (string | undefined)[] = [
  undefined,
  "6 3",
  "2 3",
  "9 3 2 3",
  "1 3",
  "12 4",
];

/** The second index line line; the first line is line. */
export function artifactSeriesDash(index: number): string | undefined {
  return SERIES_DASH[index % SERIES_DASH.length];
}

const SERIES_SYMBOL = ["circle", "cross", "diamond", "square", "triangle", "star"] as const;

/** The point shape of the distinctive chart; equal to the line, is the second identity clue outside of the color. */
export function artifactSeriesSymbol(index: number): (typeof SERIES_SYMBOL)[number] {
  return SERIES_SYMBOL[index % SERIES_SYMBOL.length]!;
}
