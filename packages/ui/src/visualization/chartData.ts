// Aggregated data of a chart spec, shared by the polar renderers and the accessible data table.
import { aggregateValues, isDiscrete, toNumber, type ChartChannel, type ChartSpec } from "./chartSpec.js";

export interface ChartPoint {
  category: string;
  series: string;
  value: number;
}

export interface ChartSlice {
  key: string;
  value: number;
}

/** Category/series values, aggregated per pair (sum by default). Categories keep their first-seen order. */
export function categoryPoints(spec: ChartSpec, category: ChartChannel, value: ChartChannel): ChartPoint[] {
  const groups = new Map<string, { category: string; series: string; values: number[]; count: number }>();
  for (const row of spec.rows) {
    const name = category.field ? String(row[category.field] ?? "") : "";
    const series = spec.color ? String(row[spec.color.field] ?? "") : "";
    const key = `${name}\u0000${series}`;
    const group = groups.get(key) ?? { category: name, series, values: [], count: 0 };
    const number = value.field ? toNumber(row[value.field]) : null;
    if (number !== null) group.values.push(number);
    group.count += 1;
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    category: group.category,
    series: group.series,
    value: aggregateValues(group.values, value.aggregate ?? "sum", group.count),
  }));
}

/** Theta values per color group (or per row), aggregated; used by arc and radial charts. */
export function thetaSlices(spec: ChartSpec): ChartSlice[] {
  const theta = spec.theta!;
  const groups = new Map<string, { values: number[]; count: number }>();
  spec.rows.forEach((row, index) => {
    const key = spec.color ? String(row[spec.color.field] ?? "") : String(index + 1);
    const group = groups.get(key) ?? { values: [], count: 0 };
    const value = theta.field ? toNumber(row[theta.field]) : 1;
    if (value !== null) group.values.push(value);
    group.count += 1;
    groups.set(key, group);
  });
  return [...groups.entries()].map(([key, group]) => ({ key, value: aggregateValues(group.values, theta.aggregate ?? "sum", group.count) }));
}

/** True for a bar chart whose categories run down the y axis. */
export function isHorizontalBar(spec: ChartSpec): boolean {
  return spec.mark === "bar" && isDiscrete(spec.y) && !isDiscrete(spec.x);
}
