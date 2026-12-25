// Pure SVG renderer for the Orvlet chart subset (specs/inline-visualization.md). The output has no
// scripts, no foreignObject, no links and no external references; every text is XML-escaped.
import {
  CHART_MAX_SERIES,
  aggregateValues,
  isDiscrete,
  toNumber,
  toTime,
  type ChartSpec,
} from "./chartSpec.js";
import {
  ChartRenderError,
  LIGHT_CHART_PALETTE,
  channelTitle,
  clip,
  distinctClips,
  escapeXml,
  formatNumber,
  formatTime,
  header,
  legend,
  niceTicks,
  round,
  seriesOf,
  textWidth,
  type ChartPalette,
} from "./chartSvgCommon.js";
import { renderRadar, renderRadial } from "./renderChartPolar.js";

export {
  ChartRenderError,
  DARK_CHART_PALETTE,
  LIGHT_CHART_PALETTE,
  escapeXml,
  formatNumber,
  niceTicks,
  type ChartPalette,
} from "./chartSvgCommon.js";

function renderArc(spec: ChartSpec, palette: ChartPalette): string {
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
  if (groups.size > CHART_MAX_SERIES) throw new ChartRenderError(`The chart has more than ${CHART_MAX_SERIES} slices.`);
  const slices = [...groups.entries()]
    .map(([key, group]) => ({ key, value: Math.max(0, aggregateValues(group.values, theta.aggregate ?? "sum", group.count)) }))
    .filter((slice) => slice.value > 0);
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  if (total <= 0) throw new ChartRenderError("The chart has no positive values to show.");
  const width = spec.width;
  const height = spec.height;
  const top = spec.title ? 40 : 16;
  const radius = Math.max(40, Math.min((height - top - 16) / 2, width * 0.3));
  const cx = 16 + radius;
  const cy = top + radius;
  const parts: string[] = [header(spec, palette, width, height)];
  let angle = -Math.PI / 2;
  slices.forEach((slice, index) => {
    const color = palette.series[index % palette.series.length]!;
    const sweep = (slice.value / total) * Math.PI * 2;
    if (slices.length === 1) {
      parts.push(`<circle cx="${round(cx)}" cy="${round(cy)}" r="${round(radius)}" fill="${color}"/>`);
    } else {
      const x1 = cx + radius * Math.cos(angle);
      const y1 = cy + radius * Math.sin(angle);
      const x2 = cx + radius * Math.cos(angle + sweep);
      const y2 = cy + radius * Math.sin(angle + sweep);
      parts.push(
        `<path d="M${round(cx)} ${round(cy)} L${round(x1)} ${round(y1)} A${round(radius)} ${round(radius)} 0 ${sweep > Math.PI ? 1 : 0} 1 ${round(x2)} ${round(y2)} Z" fill="${color}" stroke="${palette.background}" stroke-width="1"/>`,
      );
    }
    const legendY = top + 12 + index * 20;
    const legendX = cx + radius + 28;
    const percent = `${Math.round((slice.value / total) * 1000) / 10}%`;
    parts.push(
      `<rect x="${round(legendX)}" y="${legendY - 9}" width="10" height="10" rx="2" fill="${color}"/>` +
        `<text x="${round(legendX + 16)}" y="${legendY}" font-size="12" fill="${palette.foreground}">${escapeXml(clip(slice.key || "(empty)", 28))}</text>` +
        `<text x="${round(legendX + 16 + textWidth(clip(slice.key || "(empty)", 28), 12) + 8)}" y="${legendY}" font-size="12" fill="${palette.subtle}">${escapeXml(`${formatNumber(slice.value)} (${percent})`)}</text>`,
    );
    angle += sweep;
  });
  parts.push("</svg>");
  return parts.join("");
}

interface Point {
  category: string | number;
  series: string;
  value: number;
}

/** Renders a parsed chart to a standalone SVG string. */
export function renderChartSvg(spec: ChartSpec, palette: ChartPalette = LIGHT_CHART_PALETTE): string {
  if (spec.mark === "arc") return renderArc(spec, palette);
  if (spec.mark === "radar") return renderRadar(spec, palette);
  if (spec.mark === "radial") return renderRadial(spec, palette);
  const horizontal = spec.mark === "bar" && isDiscrete(spec.y) && !isDiscrete(spec.x);
  const categoryChannel = (horizontal ? spec.y : spec.x)!;
  const valueChannel = (horizontal ? spec.x : spec.y)!;
  if (isDiscrete(valueChannel) && !valueChannel.aggregate) {
    throw new ChartRenderError("One of x or y must be quantitative.");
  }
  const series = seriesOf(spec, palette);
  const band = spec.mark === "bar" || spec.mark === "tick" || isDiscrete(categoryChannel);
  const temporal = categoryChannel.type === "temporal";

  // Category key per row: a label for band scales, a number for continuous scales.
  const times = temporal
    ? spec.rows.map((row) => (categoryChannel.field ? toTime(row[categoryChannel.field]) : null))
    : [];
  const validTimes = times.filter((time): time is number => time !== null);
  const allYears = validTimes.every((time) => new Date(time).getUTCMonth() === 0 && new Date(time).getUTCDate() === 1);
  const allMonths = validTimes.every((time) => new Date(time).getUTCDate() === 1);

  const grouped = new Map<string, { category: string | number; series: string; values: number[]; count: number }>();
  const rawPoints: Point[] = [];
  spec.rows.forEach((row, index) => {
    let category: string | number | null;
    if (temporal) {
      const time = times[index] ?? null;
      category = time === null ? null : band ? formatTime(time, allYears, allMonths) : time;
    } else if (band) {
      category = categoryChannel.field ? String(row[categoryChannel.field] ?? "") : "";
    } else {
      category = categoryChannel.field ? toNumber(row[categoryChannel.field]) : null;
    }
    if (category === null) return;
    const seriesKey = spec.color ? String(row[spec.color.field] ?? "") : "";
    const value = valueChannel.field ? toNumber(row[valueChannel.field]) : null;
    if (!valueChannel.aggregate && !band) {
      if (value !== null) rawPoints.push({ category, series: seriesKey, value });
      return;
    }
    const key = `${String(category)}\u0000${seriesKey}`;
    const group = grouped.get(key) ?? { category, series: seriesKey, values: [], count: 0 };
    if (value !== null) group.values.push(value);
    group.count += 1;
    grouped.set(key, group);
  });
  const points: Point[] = rawPoints.length
    ? rawPoints
    : [...grouped.values()].map((group) => ({
        category: group.category,
        series: group.series,
        value: aggregateValues(group.values, valueChannel.aggregate ?? "sum", group.count),
      }));
  if (points.length === 0) throw new ChartRenderError("The chart has no values to show.");

  // Categories in order of appearance (temporal and quantitative bands sort by value).
  let categories: Array<string | number> = [];
  if (band) {
    for (const point of points) if (!categories.includes(point.category)) categories.push(point.category);
    if (temporal) categories.sort();
    else if (categoryChannel.type === "quantitative") categories.sort((a, b) => Number(a) - Number(b));
    // An explicit sort on the category orders the labels; otherwise appearance order is kept.
    if (categoryChannel.sort) {
      categories.sort((a, b) => (categoryChannel.sort === "descending" ? String(b).localeCompare(String(a)) : String(a).localeCompare(String(b))));
    }
    if (categories.length > 200) throw new ChartRenderError("The chart has more than 200 categories.");
  } else {
    categories = [];
  }

  // Stacked bars: each point spans [from, to] on top of the earlier series of its category.
  const spans = new Map<Point, [number, number]>();
  if (spec.stack && spec.mark === "bar") {
    const totals = new Map<string, { up: number; down: number }>();
    for (const point of points) {
      const total = totals.get(String(point.category)) ?? { up: 0, down: 0 };
      if (point.value >= 0) {
        spans.set(point, [total.up, total.up + point.value]);
        total.up += point.value;
      } else {
        spans.set(point, [total.down + point.value, total.down]);
        total.down += point.value;
      }
      totals.set(String(point.category), total);
    }
  }
  const values = spans.size ? [...spans.values()].flat() : points.map((point) => point.value);
  const includeZero = spec.mark === "bar" || spec.mark === "area" || spec.mark === "tick";
  const minValue = Math.min(...values, ...(includeZero ? [0] : []));
  const maxValue = Math.max(...values, ...(includeZero ? [0] : []));
  const valueTicks = niceTicks(minValue, maxValue);
  const valueMin = valueTicks[0]!;
  const valueMax = valueTicks[valueTicks.length - 1]!;

  const width = spec.width;
  const height = spec.height;
  const legendInfo = legend(series, palette, 16, spec.title ? 46 : 20, width - 32);
  const top = (spec.title ? 36 : 12) + (legendInfo.height ? legendInfo.height + 6 : 6);

  const valueLabels = valueTicks.map(formatNumber);
  const categoryLabels = band ? distinctClips(categories.map(String), 16) : [];
  let left: number;
  let bottom: number;
  let rotate = false;
  if (horizontal) {
    left = 16 + Math.max(...categoryLabels.map((label) => textWidth(label, 11)), 20) + 8;
    bottom = 40;
  } else {
    left = 16 + Math.max(...valueLabels.map((label) => textWidth(label, 11)), 20) + 8 + 14;
    const slot = band ? (width - left - 16) / Math.max(1, categories.length) : 80;
    rotate = band && categoryLabels.some((label) => textWidth(label, 11) > slot - 4);
    bottom = rotate ? 24 + Math.min(90, Math.max(...categoryLabels.map((label) => textWidth(label, 11))) * 0.7) : 40;
  }
  const plotX = left;
  const plotY = top;
  const plotW = Math.max(40, width - left - 16);
  const plotH = Math.max(40, height - top - bottom);

  const valueToPixel = (value: number) =>
    horizontal
      ? plotX + ((value - valueMin) / (valueMax - valueMin || 1)) * plotW
      : plotY + plotH - ((value - valueMin) / (valueMax - valueMin || 1)) * plotH;

  const parts: string[] = [header(spec, palette, width, height), legendInfo.svg];

  // Value axis grid and labels.
  valueTicks.forEach((tick, index) => {
    const position = round(valueToPixel(tick));
    if (horizontal) {
      parts.push(`<line x1="${position}" y1="${plotY}" x2="${position}" y2="${round(plotY + plotH)}" stroke="${palette.grid}" stroke-width="1"/>`);
      parts.push(`<text x="${position}" y="${round(plotY + plotH + 16)}" font-size="11" text-anchor="middle" fill="${palette.subtle}">${escapeXml(valueLabels[index]!)}</text>`);
    } else {
      parts.push(`<line x1="${plotX}" y1="${position}" x2="${round(plotX + plotW)}" y2="${position}" stroke="${palette.grid}" stroke-width="1"/>`);
      parts.push(`<text x="${round(plotX - 6)}" y="${round(position + 4)}" font-size="11" text-anchor="end" fill="${palette.subtle}">${escapeXml(valueLabels[index]!)}</text>`);
    }
  });

  // Category / continuous axis.
  let categoryToPixel: (category: string | number) => number;
  let bandwidth = 0;
  if (band) {
    const span = horizontal ? plotH : plotW;
    bandwidth = span / Math.max(1, categories.length);
    categoryToPixel = (category) => (horizontal ? plotY : plotX) + categories.indexOf(category) * bandwidth + bandwidth / 2;
    categories.forEach((category, index) => {
      const center = round(categoryToPixel(category));
      const label = escapeXml(categoryLabels[index]!);
      if (horizontal) {
        parts.push(`<text x="${round(plotX - 6)}" y="${round(center + 4)}" font-size="11" text-anchor="end" fill="${palette.subtle}">${label}</text>`);
      } else if (rotate) {
        parts.push(`<text x="${center}" y="${round(plotY + plotH + 12)}" font-size="11" text-anchor="end" transform="rotate(-40 ${center} ${round(plotY + plotH + 12)})" fill="${palette.subtle}">${label}</text>`);
      } else {
        parts.push(`<text x="${center}" y="${round(plotY + plotH + 16)}" font-size="11" text-anchor="middle" fill="${palette.subtle}">${label}</text>`);
      }
    });
  } else {
    const numeric = points.map((point) => Number(point.category));
    const domainTicks = temporal ? [] : niceTicks(Math.min(...numeric), Math.max(...numeric));
    const domainMin = temporal ? Math.min(...numeric) : domainTicks[0]!;
    const domainMax = temporal ? Math.max(...numeric) : domainTicks[domainTicks.length - 1]!;
    categoryToPixel = (category) => plotX + ((Number(category) - domainMin) / (domainMax - domainMin || 1)) * plotW;
    const tickValues = temporal
      ? Array.from({ length: 5 }, (_, index) => domainMin + ((domainMax - domainMin) * index) / 4)
      : domainTicks;
    for (const tick of tickValues) {
      const x = round(categoryToPixel(tick));
      const label = temporal ? formatTime(tick, allYears, allMonths) : formatNumber(tick);
      parts.push(`<text x="${x}" y="${round(plotY + plotH + 16)}" font-size="11" text-anchor="middle" fill="${palette.subtle}">${escapeXml(label)}</text>`);
    }
  }

  // Axis lines and titles.
  parts.push(
    `<line x1="${plotX}" y1="${round(plotY + plotH)}" x2="${round(plotX + plotW)}" y2="${round(plotY + plotH)}" stroke="${palette.subtle}" stroke-width="1"/>`,
  );
  const xTitle = channelTitle(spec.x);
  const yTitle = channelTitle(spec.y);
  if (xTitle) {
    parts.push(`<text x="${round(plotX + plotW / 2)}" y="${height - 6}" font-size="11" text-anchor="middle" fill="${palette.subtle}">${escapeXml(clip(xTitle, 60))}</text>`);
  }
  if (yTitle && !horizontal) {
    parts.push(`<text x="12" y="${round(plotY + plotH / 2)}" font-size="11" text-anchor="middle" transform="rotate(-90 12 ${round(plotY + plotH / 2)})" fill="${palette.subtle}">${escapeXml(clip(yTitle, 60))}</text>`);
  }

  // Marks.
  const zero = valueToPixel(Math.max(valueMin, Math.min(0, valueMax)));
  if (spec.mark === "bar" || spec.mark === "tick") {
    const groupWidth = bandwidth * 0.8;
    const barWidth = spans.size ? groupWidth : groupWidth / series.length;
    for (const point of points) {
      const index = series.findIndex((item) => item.key === point.series);
      const color = series[index]?.color ?? palette.series[0]!;
      const start = categoryToPixel(point.category) - groupWidth / 2 + (spans.size ? 0 : index * barWidth);
      const span = spans.get(point);
      const end = valueToPixel(span ? span[1] : point.value);
      const base = span ? valueToPixel(span[0]) : zero;
      if (spec.mark === "tick") {
        parts.push(
          horizontal
            ? `<line x1="${round(end)}" y1="${round(start)}" x2="${round(end)}" y2="${round(start + barWidth)}" stroke="${color}" stroke-width="2"/>`
            : `<line x1="${round(start)}" y1="${round(end)}" x2="${round(start + barWidth)}" y2="${round(end)}" stroke="${color}" stroke-width="2"/>`,
        );
      } else if (horizontal) {
        parts.push(`<rect x="${round(Math.min(base, end))}" y="${round(start)}" width="${round(Math.abs(end - base))}" height="${round(Math.max(1, barWidth - 1))}" fill="${color}"/>`);
      } else {
        parts.push(`<rect x="${round(start)}" y="${round(Math.min(base, end))}" width="${round(Math.max(1, barWidth - 1))}" height="${round(Math.abs(end - base))}" fill="${color}"/>`);
      }
    }
  } else {
    for (const item of series) {
      const own = points
        .filter((point) => point.series === item.key)
        .map((point) => ({ x: categoryToPixel(point.category), y: valueToPixel(point.value) }))
        .sort((a, b) => a.x - b.x);
      if (own.length === 0) continue;
      if (spec.mark === "line" || spec.mark === "area") {
        const path = own.map((point, index) => `${index === 0 ? "M" : "L"}${round(point.x)} ${round(point.y)}`).join(" ");
        if (spec.mark === "area") {
          parts.push(
            `<path d="${path} L${round(own[own.length - 1]!.x)} ${round(zero)} L${round(own[0]!.x)} ${round(zero)} Z" fill="${item.color}" fill-opacity="0.35" stroke="none"/>`,
          );
        }
        parts.push(`<path d="${path}" fill="none" stroke="${item.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
        if (own.length <= 60) {
          for (const point of own) parts.push(`<circle cx="${round(point.x)}" cy="${round(point.y)}" r="2.5" fill="${item.color}"/>`);
        }
      } else {
        for (const point of own) {
          parts.push(`<circle cx="${round(point.x)}" cy="${round(point.y)}" r="3.5" fill="${item.color}" fill-opacity="0.85"/>`);
        }
      }
    }
  }
  parts.push("</svg>");
  return parts.join("");
}
