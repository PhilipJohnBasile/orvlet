// Accessible data table of a chart: the same aggregated values the SVG draws, as plain text cells.
import { categoryPoints, isHorizontalBar, thetaSlices } from "./chartData.js";
import { isDiscrete, toNumber, type ChartChannel, type ChartSpec } from "./chartSpec.js";
import { formatNumber } from "./chartSvgCommon.js";

export const CHART_TABLE_MAX_ROWS = 200;

export interface ChartDataTable {
  caption: string;
  headers: string[];
  rows: string[][];
  truncated: boolean;
}

function title(channel: ChartChannel | undefined, fallback: string): string {
  if (!channel) return fallback;
  if (channel.title) return channel.title;
  if (channel.aggregate === "count") return "Count";
  return channel.aggregate && channel.aggregate !== "sum" ? `${channel.aggregate} of ${channel.field}` : (channel.field ?? fallback);
}

export function chartDataTable(spec: ChartSpec): ChartDataTable {
  const caption = spec.title ?? spec.description ?? "Chart data";
  let headers: string[];
  let rows: string[][];
  if (spec.mark === "arc" || spec.mark === "radial") {
    headers = [spec.color?.title ?? spec.color?.field ?? "Item", title(spec.theta, "Value")];
    rows = thetaSlices(spec).map((slice) => [slice.key || "(empty)", formatNumber(slice.value)]);
  } else {
    const horizontal = isHorizontalBar(spec);
    const category = horizontal ? spec.y! : spec.x!;
    const value = horizontal ? spec.x! : spec.y!;
    const withSeries = Boolean(spec.color);
    headers = [title(category, "Category"), ...(withSeries ? [spec.color!.title ?? spec.color!.field] : []), title(value, "Value")];
    const grouped = spec.mark === "radar" || spec.mark === "bar" || Boolean(value.aggregate) || isDiscrete(category);
    if (grouped) {
      rows = categoryPoints(spec, category, value).map((point) => [
        point.category || "(empty)",
        ...(withSeries ? [point.series || "(empty)"] : []),
        formatNumber(point.value),
      ]);
    } else {
      rows = spec.rows.flatMap((row) => {
        const number = value.field ? toNumber(row[value.field]) : null;
        if (number === null) return [];
        return [[String(category.field ? (row[category.field] ?? "") : ""), ...(withSeries ? [String(row[spec.color!.field] ?? "")] : []), formatNumber(number)]];
      });
    }
  }
  return { caption, headers, rows: rows.slice(0, CHART_TABLE_MAX_ROWS), truncated: rows.length > CHART_TABLE_MAX_ROWS };
}
