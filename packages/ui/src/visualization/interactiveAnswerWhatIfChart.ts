import { parseChartSpec, type ChartSpec } from "./chartSpec.js";
import {
  whatIfAxisLabel,
  whatIfCategory,
  whatIfValueLabel,
  type WhatIfComponent,
  type WhatIfSimulation,
} from "./interactiveAnswerWhatIfModel.js";

// The chart a what-if card draws from its derived rows (specs/intelligent-answers.md, "Linked
// what-if charts and bounded simulations"): a plot by row, named bars, or a histogram of one series.

/** Twelve significant digits keep floating-point noise out of chart labels. */
function tidy(value: number): number {
  return Number(value.toPrecision(12));
}

/** Counts of one series' finite values in equal bins from min to max; values outside are left out. */
export function whatIfHistogram(component: WhatIfComponent, simulation: WhatIfSimulation) {
  const histogram = component.histogram;
  if (!histogram) return null;
  const index = component.series.findIndex((series) => series.label === histogram.series);
  const { min, max, count } = histogram.bins;
  const width = (max - min) / count;
  const counts = Array.from({ length: count }, () => 0);
  let outside = 0;
  for (const row of simulation.rows) {
    const value = row.series[index];
    if (value === null || value === undefined) continue;
    if (value < min || value > max) {
      outside++;
      continue;
    }
    counts[Math.min(count - 1, Math.floor((value - min) / width))]! += 1;
  }
  const precision = histogram.precision ?? 2;
  const format = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: precision, minimumFractionDigits: precision });
  return {
    bins: counts.map((total, bin) => ({ label: `${format(min + bin * width)}–${format(min + (bin + 1) * width)}`, count: total })),
    outside,
  };
}

/** The derived chart, validated by the existing chart subset; null when nothing can be plotted. */
export function whatIfChartSpec(component: WhatIfComponent, simulation: WhatIfSimulation): ChartSpec | null {
  const histogram = whatIfHistogram(component, simulation);
  if (histogram) {
    if (!histogram.bins.some((bin) => bin.count > 0)) return null;
    const parsed = parseChartSpec(
      JSON.stringify({
        width: 560,
        height: 280,
        mark: "bar",
        data: { values: histogram.bins.map((bin) => ({ x: bin.label, y: bin.count })) },
        encoding: {
          x: { field: "x", type: "nominal", title: component.histogram!.series },
          y: { field: "y", type: "quantitative", title: component.yLabel ?? "Count" },
        },
      }),
    );
    return parsed.ok ? parsed.spec : null;
  }
  const multiple = component.series.length > 1;
  const categorical = Boolean(component.x?.categories);
  const values: Array<Record<string, string | number>> = [];
  for (const row of simulation.rows) {
    component.series.forEach((series, index) => {
      const value = row.series[index];
      if (value === null || value === undefined) return;
      values.push({ x: whatIfCategory(component, row) ?? tidy(row.x), y: tidy(value), ...(multiple ? { series: series.label } : {}) });
    });
  }
  if (values.length === 0) return null;
  const parsed = parseChartSpec(
    JSON.stringify({
      width: 560,
      height: 280,
      mark: component.mark ?? "line",
      data: { values },
      encoding: {
        x: { field: "x", type: categorical ? "nominal" : "quantitative", title: whatIfAxisLabel(component) },
        y: { field: "y", type: "quantitative", title: whatIfValueLabel(component) },
        ...(multiple ? { color: { field: "series", title: "Series" } } : {}),
      },
    }),
  );
  return parsed.ok ? parsed.spec : null;
}

/** Alternative text for the drawn chart. */
export function whatIfChartDescription(component: WhatIfComponent): string {
  if (component.histogram)
    return `${component.title}: histogram of ${component.histogram.series} over every row, for the current inputs`;
  const series = component.series.map((series) => series.label).join(", ");
  return `${component.title}: ${series} by ${whatIfAxisLabel(component)}, for the current inputs`;
}
