// Deterministic SVG charts for the Chart tool (specs/chart-tool.md; ledger row 2382). Pure: no
// clock, no randomness and no font lookup, so the same input always writes the same bytes.

export type ChartKind = "bar" | "line" | "pie";
export interface ChartPoint {
  label: string;
  value: number;
}

const COLORS = ["#2563eb", "#16a34a", "#dc2626", "#ca8a04", "#7c3aed", "#0891b2", "#db2777", "#65a30d"];
const FONT = "font-family=\"system-ui, -apple-system, Segoe UI, sans-serif\"";

const escapeXml = (text: string) => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
const round = (value: number) => Math.round(value * 100) / 100;

function shortLabel(label: string): string {
  return label.length <= 18 ? label : `${label.slice(0, 17)}…`;
}

function niceValue(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(rounded);
}

export function renderChartSvg(input: {
  title?: string;
  kind: ChartKind;
  data: readonly ChartPoint[];
  width?: number;
  height?: number;
}): string {
  const width = input.width ?? 720;
  const height = input.height ?? 420;
  const title = input.title ?? "Chart";
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)}">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="${width / 2}" y="26" text-anchor="middle" ${FONT} font-size="18" font-weight="600" fill="#111827">${escapeXml(title)}</text>`,
  ];
  if (input.kind === "pie") renderPie(parts, input.data, width, height);
  else renderAxes(parts, { ...input, width, height });
  parts.push("</svg>");
  return parts.join("\n");
}

function renderAxes(parts: string[], input: { kind: ChartKind; data: readonly ChartPoint[]; width: number; height: number }) {
  const { data, width, height, kind } = input;
  const left = 64;
  const right = 24;
  const top = 48;
  const bottom = 72;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const values = data.map((point) => point.value);
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  const span = max - min || 1;
  const yOf = (value: number) => top + plotHeight - ((value - min) / span) * plotHeight;
  const baseline = yOf(0);
  // Four horizontal grid lines with their values.
  for (let index = 0; index <= 4; index += 1) {
    const value = min + (span * index) / 4;
    const y = yOf(value);
    parts.push(`<line x1="${left}" y1="${round(y)}" x2="${width - right}" y2="${round(y)}" stroke="#e5e7eb" stroke-width="1"/>`);
    parts.push(`<text x="${left - 8}" y="${round(y + 4)}" text-anchor="end" ${FONT} font-size="11" fill="#6b7280">${escapeXml(niceValue(value))}</text>`);
  }
  parts.push(`<line x1="${left}" y1="${round(baseline)}" x2="${width - right}" y2="${round(baseline)}" stroke="#111827" stroke-width="1"/>`);
  const step = plotWidth / data.length;
  const barWidth = Math.max(2, Math.min(54, step * 0.62));
  if (kind === "bar") {
    data.forEach((point, index) => {
      const x = left + step * index + (step - barWidth) / 2;
      const y = yOf(Math.max(0, point.value));
      const yZero = yOf(Math.min(0, point.value));
      const barHeight = Math.max(1, yZero - y);
      parts.push(`<rect x="${round(x)}" y="${round(y)}" width="${round(barWidth)}" height="${round(barHeight)}" fill="${COLORS[index % COLORS.length]}" rx="2"/>`);
    });
  } else {
    const points = data.map((point, index) => `${round(left + step * index + step / 2)},${round(yOf(point.value))}`).join(" ");
    parts.push(`<polyline points="${points}" fill="none" stroke="${COLORS[0]}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`);
    data.forEach((point, index) => {
      parts.push(`<circle cx="${round(left + step * index + step / 2)}" cy="${round(yOf(point.value))}" r="3.5" fill="#ffffff" stroke="${COLORS[0]}" stroke-width="2"/>`);
    });
  }
  const labelEvery = Math.max(1, Math.ceil(data.length / Math.max(1, Math.floor(plotWidth / 72))));
  data.forEach((point, index) => {
    if (index % labelEvery !== 0) return;
    const x = left + step * index + step / 2;
    parts.push(`<text x="${round(x)}" y="${height - bottom + 20}" text-anchor="end" transform="rotate(-35 ${round(x)} ${height - bottom + 20})" ${FONT} font-size="11" fill="#374151">${escapeXml(shortLabel(point.label))}</text>`);
  });
}

function renderPie(parts: string[], data: readonly ChartPoint[], width: number, height: number) {
  const total = data.reduce((sum, point) => sum + point.value, 0) || 1;
  const centreX = width / 2;
  const centreY = Math.max(120, height / 2);
  const radius = Math.min(width, height - 96) / 3;
  let angle = -Math.PI / 2;
  const sliceLabel = (index: number) => `${data[index]!.label} ${Math.round((data[index]!.value / total) * 100)}%`;
  data.forEach((point, index) => {
    const sweep = (point.value / total) * Math.PI * 2;
    const end = angle + sweep;
    const x1 = centreX + radius * Math.cos(angle);
    const y1 = centreY + radius * Math.sin(angle);
    const x2 = centreX + radius * Math.cos(end);
    const y2 = centreY + radius * Math.sin(end);
    const large = sweep > Math.PI ? 1 : 0;
    if (sweep > 0) {
      parts.push(`<path d="M ${round(centreX)} ${round(centreY)} L ${round(x1)} ${round(y1)} A ${round(radius)} ${round(radius)} 0 ${large} 1 ${round(x2)} ${round(y2)} Z" fill="${COLORS[index % COLORS.length]}" stroke="#ffffff" stroke-width="1.5"/>`);
    }
    const mid = angle + sweep / 2;
    if (sweep > 0.25) {
      const labelX = centreX + radius * 0.66 * Math.cos(mid);
      const labelY = centreY + radius * 0.66 * Math.sin(mid);
      parts.push(`<text x="${round(labelX)}" y="${round(labelY)}" text-anchor="middle" ${FONT} font-size="11" font-weight="600" fill="#ffffff">${escapeXml(sliceLabel(index))}</text>`);
    }
    angle = end;
  });
  // The legend below the pie, in two columns when it is long.
  const perColumn = Math.ceil(data.length / 2);
  data.forEach((point, index) => {
    const column = Math.floor(index / perColumn);
    const row = index % perColumn;
    const x = width / 2 - (perColumn > 0 ? 130 : 0) + column * 260;
    const y = centreY + radius + 24 + row * 18;
    parts.push(`<rect x="${round(x)}" y="${round(y - 9)}" width="10" height="10" fill="${COLORS[index % COLORS.length]}" rx="2"/>`);
    parts.push(`<text x="${round(x + 16)}" y="${round(y)}" ${FONT} font-size="12" fill="#374151">${escapeXml(`${point.label}: ${niceValue(point.value)}`)}</text>`);
  });
}
