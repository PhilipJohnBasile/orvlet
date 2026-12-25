// Shared SVG chart helpers: palettes, escaping, number formatting, series, header and legend.
import { CHART_MAX_SERIES, type ChartChannel, type ChartSpec } from "./chartSpec.js";

export interface ChartPalette {
  background: string;
  foreground: string;
  subtle: string;
  grid: string;
  series: readonly string[];
}

// Ten categorical colors that stay distinguishable on light and dark backgrounds.
const SERIES = ["#4e79a7", "#f28e2b", "#59a14f", "#e15759", "#76b7b2", "#edc948", "#b07aa1", "#ff9da7", "#9c755f", "#bab0ac", "#86bcb6", "#d37295"];

export const LIGHT_CHART_PALETTE: ChartPalette = {
  background: "#ffffff",
  foreground: "#27272a",
  subtle: "#6b6b73",
  grid: "#e4e4e7",
  series: SERIES,
};
export const DARK_CHART_PALETTE: ChartPalette = {
  background: "#18181b",
  foreground: "#f4f4f5",
  subtle: "#a1a1aa",
  grid: "#3f3f46",
  series: SERIES,
};

export class ChartRenderError extends Error {}

/** Drops C0 control characters other than tab, line feed and carriage return (not allowed in XML). */
function withoutControlCharacters(text: string): string {
  let result = "";
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) result += character;
  }
  return result;
}

export function escapeXml(text: string): string {
  return withoutControlCharacters(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const FONT = "ui-sans-serif, system-ui, -apple-system, sans-serif";
export const round = (value: number) => Math.round(value * 100) / 100;
export const textWidth = (text: string, size: number) => text.length * size * 0.6;

export function formatNumber(value: number): string {
  const abs = Math.abs(value);
  const trim = (text: string) => text.replace(/\.0+$|(\.\d*?)0+$/, "$1");
  if (abs >= 1e9) return `${trim((value / 1e9).toFixed(1))}B`;
  if (abs >= 1e6) return `${trim((value / 1e6).toFixed(1))}M`;
  if (abs >= 1e4) return `${trim((value / 1e3).toFixed(1))}k`;
  if (abs >= 100 || Number.isInteger(value)) return String(Math.round(value));
  return trim(value.toFixed(2));
}

export function niceTicks(min: number, max: number, count = 5): number[] {
  if (min === max) {
    const pad = min === 0 ? 1 : Math.abs(min) * 0.1;
    min -= pad;
    max += pad;
  }
  const raw = (max - min) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= raw) ?? power * 10;
  const start = Math.floor(min / step) * step;
  const end = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let value = start; value <= end + step / 2 && ticks.length < 50; value += step) ticks.push(round(value));
  return ticks;
}

export function formatTime(value: number, allYears: boolean, allMonths: boolean): string {
  const date = new Date(value);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  if (allYears) return String(year);
  if (allMonths) return `${year}-${month}`;
  return `${year}-${month}-${day}`;
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Clips axis labels, keeping each end ("Car behi…Door 1") when plain clips would look the same. */
export function distinctClips(labels: string[], max: number): string[] {
  const plain = labels.map((label) => clip(label, max));
  if (new Set(plain).size === new Set(labels).size) return plain;
  const tail = Math.floor((max - 1) / 2);
  const keepEnds = (label: string) => `${label.slice(0, max - 1 - tail).trimEnd()}…${label.slice(-tail).trimStart()}`;
  return labels.map((label) => (label.length > max ? keepEnds(label) : label));
}

export function channelTitle(channel: ChartChannel | undefined): string {
  if (!channel) return "";
  if (channel.title) return channel.title;
  if (channel.aggregate === "count") return "Count";
  return channel.aggregate && channel.aggregate !== "sum" ? `${channel.aggregate} of ${channel.field}` : (channel.field ?? "");
}

export interface Series {
  key: string;
  color: string;
}

export function seriesOf(spec: ChartSpec, palette: ChartPalette): Series[] {
  if (!spec.color) return [{ key: "", color: palette.series[0]! }];
  const keys: string[] = [];
  for (const row of spec.rows) {
    const key = String(row[spec.color.field] ?? "");
    if (!keys.includes(key)) keys.push(key);
  }
  if (keys.length > CHART_MAX_SERIES) throw new ChartRenderError(`The chart has more than ${CHART_MAX_SERIES} color groups.`);
  return keys.map((key, index) => ({ key, color: palette.series[index % palette.series.length]! }));
}

export function header(spec: ChartSpec, palette: ChartPalette, width: number, height: number): string {
  const label = escapeXml(spec.title ?? spec.description ?? "Chart");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${label}" font-family="${FONT}">` +
    `<title>${label}</title>` +
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.background}"/>` +
    (spec.title
      ? `<text x="16" y="24" font-size="14" font-weight="600" fill="${palette.foreground}">${escapeXml(clip(spec.title, 90))}</text>`
      : "")
  );
}

export function legend(series: readonly Series[], palette: ChartPalette, x: number, y: number, maxWidth: number): { svg: string; height: number } {
  if (series.length <= 1 && series[0]?.key === "") return { svg: "", height: 0 };
  let cursorX = x;
  let cursorY = y;
  const parts: string[] = [];
  for (const item of series) {
    const label = clip(item.key || "(empty)", 24);
    const width = 16 + textWidth(label, 11) + 14;
    if (cursorX + width > x + maxWidth && cursorX > x) {
      cursorX = x;
      cursorY += 18;
    }
    parts.push(
      `<rect x="${round(cursorX)}" y="${round(cursorY - 9)}" width="10" height="10" rx="2" fill="${item.color}"/>` +
        `<text x="${round(cursorX + 14)}" y="${round(cursorY)}" font-size="11" fill="${palette.subtle}">${escapeXml(label)}</text>`,
    );
    cursorX += width;
  }
  return { svg: parts.join(""), height: cursorY - y + 18 };
}
