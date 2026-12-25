// The Orvlet chart subset of Vega-Lite v5 (specs/inline-visualization.md). Parses and validates a
// chart spec and prepares its data. No expressions are evaluated and no URL is ever accepted.

export type ChartMark = "bar" | "line" | "area" | "point" | "tick" | "arc" | "radar" | "radial";
export type FieldType = "quantitative" | "nominal" | "ordinal" | "temporal";
export type Aggregate = "sum" | "mean" | "median" | "min" | "max" | "count";

export interface ChartChannel {
  field?: string;
  type: FieldType;
  aggregate?: Aggregate;
  title?: string;
  sort?: "ascending" | "descending" | null;
}

export interface ChartSpec {
  title?: string;
  description?: string;
  mark: ChartMark;
  width: number;
  height: number;
  x?: ChartChannel;
  y?: ChartChannel;
  color?: { field: string; title?: string };
  theta?: ChartChannel;
  /** Stacked bar: series of one category are stacked instead of grouped. */
  stack?: boolean;
  /** Radial gauge: the value that fills the ring (default 100). */
  max?: number;
  rows: Array<Record<string, string | number | boolean | null>>;
}

export type ChartParseResult = { ok: true; spec: ChartSpec } | { ok: false; error: string };

export const CHART_MAX_SOURCE_CHARS = 1024 * 1024;
export const CHART_MAX_ROWS = 5000;
export const CHART_MAX_SERIES = 12;
export const CHART_LANGUAGES: ReadonlySet<string> = new Set(["vega-lite", "vegalite", "vl", "chart"]);

const MARKS: ReadonlySet<string> = new Set(["bar", "line", "area", "point", "circle", "tick", "arc", "radar", "radial"]);
const TYPES: ReadonlySet<string> = new Set(["quantitative", "nominal", "ordinal", "temporal"]);
const AGGREGATES: Readonly<Record<string, Aggregate>> = {
  sum: "sum",
  mean: "mean",
  average: "mean",
  median: "median",
  min: "min",
  max: "max",
  count: "count",
};
const UNSUPPORTED_KEYS = ["transform", "layer", "concat", "hconcat", "vconcat", "facet", "repeat", "params", "selection", "datasets"];

export function isChartLanguage(language: string | undefined): boolean {
  return CHART_LANGUAGES.has((language ?? "").trim().toLowerCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = 200): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim().slice(0, max);
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value.join(" ").trim().slice(0, max) || undefined;
  if (isRecord(value) && typeof value.text === "string") return text(value.text, max);
  return undefined;
}

function size(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

function parseChannel(raw: unknown, name: string): ChartChannel | string | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return `encoding.${name} must be an object`;
  const aggregate = raw.aggregate === undefined ? undefined : AGGREGATES[String(raw.aggregate)];
  if (raw.aggregate !== undefined && !aggregate) return `encoding.${name}.aggregate "${String(raw.aggregate)}" is not supported`;
  const field = typeof raw.field === "string" && raw.field.trim() ? raw.field : undefined;
  if (!field && aggregate !== "count") return `encoding.${name} needs a field`;
  const type = typeof raw.type === "string" ? raw.type : aggregate ? "quantitative" : undefined;
  if (!type || !TYPES.has(type)) return `encoding.${name}.type must be quantitative, nominal, ordinal or temporal`;
  const sort = raw.sort === "ascending" || raw.sort === "descending" || raw.sort === null ? raw.sort : undefined;
  const title = text(raw.title, 80);
  return {
    ...(field ? { field } : {}),
    type: type as FieldType,
    ...(aggregate ? { aggregate } : {}),
    ...(title ? { title } : {}),
    ...(sort !== undefined ? { sort } : {}),
  };
}

function cell(value: unknown): string | number | boolean | null {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return null;
}

/** Parses the JSON body of a `vega-lite` code block. */
export function parseChartSpec(source: string): ChartParseResult {
  if (source.length > CHART_MAX_SOURCE_CHARS) return { ok: false, error: "The chart is larger than 1 MiB." };
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return { ok: false, error: "The chart is not valid JSON." };
  }
  if (!isRecord(raw)) return { ok: false, error: "The chart must be a JSON object." };
  for (const key of UNSUPPORTED_KEYS) {
    if (key in raw) return { ok: false, error: `"${key}" is not supported in inline charts.` };
  }
  const data = raw.data;
  if (!isRecord(data)) return { ok: false, error: "The chart needs data.values." };
  if ("url" in data || "name" in data) return { ok: false, error: "Inline charts only use data.values; data.url is never loaded." };
  if (!Array.isArray(data.values)) return { ok: false, error: "The chart needs data.values (an array)." };
  if (data.values.length > CHART_MAX_ROWS) return { ok: false, error: `The chart has more than ${CHART_MAX_ROWS} data rows.` };
  const rows: ChartSpec["rows"] = [];
  for (const value of data.values) {
    if (!isRecord(value)) return { ok: false, error: "Every data value must be an object." };
    rows.push(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cell(item)])));
  }

  const markName = typeof raw.mark === "string" ? raw.mark : isRecord(raw.mark) ? raw.mark.type : undefined;
  if (typeof markName !== "string" || !MARKS.has(markName)) {
    return { ok: false, error: "mark must be bar, line, area, point, circle, tick, arc, radar or radial." };
  }
  const mark: ChartMark = markName === "circle" ? "point" : (markName as ChartMark);
  const encoding = isRecord(raw.encoding) ? raw.encoding : {};

  const channels: Record<string, ChartChannel | undefined> = {};
  for (const name of ["x", "y", "theta"]) {
    const parsed = parseChannel(encoding[name], name);
    if (typeof parsed === "string") return { ok: false, error: parsed };
    channels[name] = parsed;
  }
  let color: ChartSpec["color"];
  if (encoding.color !== undefined) {
    if (!isRecord(encoding.color) || typeof encoding.color.field !== "string") {
      return { ok: false, error: "encoding.color needs a field." };
    }
    const title = text(encoding.color.title, 80);
    color = { field: encoding.color.field, ...(title ? { title } : {}) };
  }

  let stack: boolean | undefined;
  for (const name of ["x", "y"]) {
    const raw = isRecord(encoding[name]) ? encoding[name].stack : undefined;
    if (raw === undefined || raw === null || raw === false) continue;
    if (raw !== true && raw !== "zero") return { ok: false, error: `encoding.${name}.stack must be true, "zero" or false.` };
    if (mark !== "bar") return { ok: false, error: "Stacking is only supported for bar charts." };
    if (!color) return { ok: false, error: "A stacked bar chart needs encoding.color." };
    stack = true;
  }
  let max: number | undefined;
  if (raw.max !== undefined) {
    if (mark !== "radial") return { ok: false, error: "max is only supported for radial charts." };
    if (typeof raw.max !== "number" || !Number.isFinite(raw.max) || raw.max <= 0) return { ok: false, error: "max must be a positive number." };
    max = raw.max;
  }

  if (mark === "arc" || mark === "radial") {
    if (!channels.theta) return { ok: false, error: `${mark === "arc" ? "An arc" : "A radial"} chart needs encoding.theta.` };
  } else if (!channels.x || !channels.y) {
    return { ok: false, error: "The chart needs encoding.x and encoding.y." };
  }
  const title = text(raw.title);
  const description = text(raw.description, 500);
  return {
    ok: true,
    spec: {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      mark,
      width: size(raw.width, 560, 160, 1200),
      height: size(raw.height, 300, 120, 800),
      ...(channels.x ? { x: channels.x } : {}),
      ...(channels.y ? { y: channels.y } : {}),
      ...(channels.theta ? { theta: channels.theta } : {}),
      ...(color ? { color } : {}),
      ...(stack ? { stack } : {}),
      ...(max !== undefined ? { max } : {}),
      rows,
    },
  };
}

export function isDiscrete(channel: ChartChannel | undefined): boolean {
  return channel?.type === "nominal" || channel?.type === "ordinal";
}

export function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.replace(/,/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  return null;
}

export function toTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // A bare year reads as that year, not as milliseconds.
    return value >= 1000 && value <= 9999 ? Date.UTC(value, 0, 1) : value;
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d{4}$/.test(trimmed)) return Date.UTC(Number(trimmed), 0, 1);
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

export function aggregateValues(values: readonly number[], aggregate: Aggregate | undefined, count: number): number {
  switch (aggregate) {
    case "count":
      return count;
    case "mean":
      return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
    case "median": {
      if (!values.length) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
    }
    case "min":
      return values.length ? Math.min(...values) : 0;
    case "max":
      return values.length ? Math.max(...values) : 0;
    case "sum":
    default:
      return values.reduce((a, b) => a + b, 0);
  }
}
