// Radar and radial (gauge / progress ring) SVG renderers. Same static, escaped output as renderChartSvg.
import { categoryPoints, thetaSlices } from "./chartData.js";
import type { ChartSpec } from "./chartSpec.js";
import {
  ChartRenderError,
  clip,
  escapeXml,
  formatNumber,
  header,
  legend,
  niceTicks,
  round,
  seriesOf,
  textWidth,
  type ChartPalette,
} from "./chartSvgCommon.js";

const RADAR_MAX_AXES = 24;
const RADIAL_MAX_RINGS = 6;

export function renderRadar(spec: ChartSpec, palette: ChartPalette): string {
  const points = categoryPoints(spec, spec.x!, spec.y!);
  const axes: string[] = [];
  for (const point of points) if (!axes.includes(point.category)) axes.push(point.category);
  if (axes.length < 3) throw new ChartRenderError("A radar chart needs at least 3 categories.");
  if (axes.length > RADAR_MAX_AXES) throw new ChartRenderError(`The chart has more than ${RADAR_MAX_AXES} categories.`);
  const series = seriesOf(spec, palette);
  const maxValue = Math.max(...points.map((point) => point.value), 0);
  const minValue = Math.min(...points.map((point) => point.value), 0);
  const ticks = niceTicks(minValue, maxValue, 4);
  const lo = ticks[0]!;
  const hi = ticks[ticks.length - 1]!;
  const { width, height } = spec;
  const legendInfo = legend(series, palette, 16, spec.title ? 46 : 20, width - 32);
  const top = (spec.title ? 40 : 14) + (legendInfo.height ? legendInfo.height + 4 : 0);
  const label = Math.min(90, Math.max(...axes.map((axis) => textWidth(clip(axis, 14), 11))));
  const radius = Math.max(30, Math.min((height - top - 34) / 2, (width - 2 * label - 40) / 2));
  const cx = width / 2;
  const cy = top + 12 + radius;
  const at = (index: number, fraction: number) => {
    const angle = -Math.PI / 2 + (index / axes.length) * Math.PI * 2;
    return { x: cx + radius * fraction * Math.cos(angle), y: cy + radius * fraction * Math.sin(angle), cos: Math.cos(angle) };
  };
  const parts: string[] = [header(spec, palette, width, height), legendInfo.svg];
  for (const tick of ticks.slice(1)) {
    const ring = axes.map((_, index) => at(index, (tick - lo) / (hi - lo || 1)));
    parts.push(`<polygon points="${ring.map((p) => `${round(p.x)},${round(p.y)}`).join(" ")}" fill="none" stroke="${palette.grid}" stroke-width="1"/>`);
    parts.push(`<text x="${round(cx + 3)}" y="${round(cy - radius * ((tick - lo) / (hi - lo || 1)) - 2)}" font-size="10" fill="${palette.subtle}">${escapeXml(formatNumber(tick))}</text>`);
  }
  axes.forEach((axis, index) => {
    const end = at(index, 1);
    const text = at(index, 1.12);
    const anchor = Math.abs(end.cos) < 0.2 ? "middle" : end.cos > 0 ? "start" : "end";
    parts.push(`<line x1="${round(cx)}" y1="${round(cy)}" x2="${round(end.x)}" y2="${round(end.y)}" stroke="${palette.grid}" stroke-width="1"/>`);
    parts.push(`<text x="${round(text.x)}" y="${round(text.y + 4)}" font-size="11" text-anchor="${anchor}" fill="${palette.foreground}">${escapeXml(clip(axis, 14))}</text>`);
  });
  for (const item of series) {
    const coords = axes.map((axis, index) => {
      const point = points.find((candidate) => candidate.category === axis && candidate.series === item.key);
      return at(index, point ? (point.value - lo) / (hi - lo || 1) : 0);
    });
    parts.push(
      `<polygon points="${coords.map((p) => `${round(p.x)},${round(p.y)}`).join(" ")}" fill="${item.color}" fill-opacity="0.25" stroke="${item.color}" stroke-width="2" stroke-linejoin="round"/>`,
    );
    for (const p of coords) parts.push(`<circle cx="${round(p.x)}" cy="${round(p.y)}" r="2.5" fill="${item.color}"/>`);
  }
  parts.push("</svg>");
  return parts.join("");
}

export function renderRadial(spec: ChartSpec, palette: ChartPalette): string {
  const slices = thetaSlices(spec).filter((slice) => Number.isFinite(slice.value));
  if (slices.length === 0) throw new ChartRenderError("The chart has no values to show.");
  if (slices.length > RADIAL_MAX_RINGS) throw new ChartRenderError(`A radial chart has at most ${RADIAL_MAX_RINGS} rings.`);
  const max = spec.max ?? 100;
  const { width, height } = spec;
  const top = spec.title ? 40 : 16;
  const outer = Math.max(40, Math.min((height - top - 16) / 2, width * 0.3));
  const stroke = Math.max(8, Math.min(22, outer / (slices.length + 1)));
  const cx = 16 + outer;
  const cy = top + outer;
  const parts: string[] = [header(spec, palette, width, height)];
  slices.forEach((slice, index) => {
    const color = palette.series[index % palette.series.length]!;
    const r = outer - stroke / 2 - index * (stroke + 4);
    if (r <= stroke / 2) return;
    const fraction = Math.max(0, Math.min(1, slice.value / max));
    parts.push(`<circle cx="${round(cx)}" cy="${round(cy)}" r="${round(r)}" fill="none" stroke="${palette.grid}" stroke-width="${round(stroke)}"/>`);
    if (fraction >= 0.9999) {
      parts.push(`<circle cx="${round(cx)}" cy="${round(cy)}" r="${round(r)}" fill="none" stroke="${color}" stroke-width="${round(stroke)}"/>`);
    } else if (fraction > 0) {
      const angle = -Math.PI / 2 + fraction * Math.PI * 2;
      parts.push(
        `<path d="M${round(cx)} ${round(cy - r)} A${round(r)} ${round(r)} 0 ${fraction > 0.5 ? 1 : 0} 1 ${round(cx + r * Math.cos(angle))} ${round(cy + r * Math.sin(angle))}" fill="none" stroke="${color}" stroke-width="${round(stroke)}" stroke-linecap="round"/>`,
      );
    }
    const legendY = top + 12 + index * 20;
    const legendX = cx + outer + 28;
    const name = clip(spec.color ? slice.key || "(empty)" : "Value", 24);
    const percent = `${Math.round(fraction * 1000) / 10}%`;
    parts.push(
      `<rect x="${round(legendX)}" y="${legendY - 9}" width="10" height="10" rx="2" fill="${color}"/>` +
        `<text x="${round(legendX + 16)}" y="${legendY}" font-size="12" fill="${palette.foreground}">${escapeXml(name)}</text>` +
        `<text x="${round(legendX + 16 + textWidth(name, 12) + 8)}" y="${legendY}" font-size="12" fill="${palette.subtle}">${escapeXml(`${formatNumber(slice.value)} / ${formatNumber(max)} (${percent})`)}</text>`,
    );
  });
  parts.push("</svg>");
  return parts.join("");
}
