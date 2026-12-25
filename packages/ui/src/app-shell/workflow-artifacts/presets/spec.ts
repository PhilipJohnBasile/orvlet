/**
 * A mirror of the spec types of `artifact` (chart / table / metrics / board) + lenient parsing.
 *
 * Here `artifact` is the **user-facing** one:
 * the script declares `artifact.chart(id, spec)` and feeds it via `report(item, id)`; it is not the engine-internal
 * `RunSettlement.artifact` "top-level return value".
 *
 * **Why re-parse on the UI side.** spec is guaranteed by the engine (zod, invalid shapes call failRun),
 * although the persisted journal is canonical JSON, by the time it reaches the v4 renderer its type has degraded to `unknown`.
 * The renderer may see: a spec written by a new CLI, a spec whose fields were written by an old CLI, or one that has been trimmed/modified.
 * The renderer should not throw an exception for an unusual case and blow up the whole side panel — this layer only does a **structural** check,
 * returns a normalized spec after rendering, and if it cannot be rendered, returns `undefined` (the caller degrades to an "unrenderable" card).
 *
 * Relaxed = Ignore extra keys unchanged, discard invalid optional fields, and mark the result unrenderable only when required fields are missing.
 */

/** The point route from an item in a report ("timing.after"). */
export type ArtifactField = {
  field: string;
  label?: string;
  unit?: string;
};

export type ArtifactChartType = "line" | "bar" | "scatter";
export type ArtifactChartScale = "linear" | "log";

const CHART_TYPES: readonly ArtifactChartType[] = ["line", "bar", "scatter"];
const CHART_SCALES: readonly ArtifactChartScale[] = ["linear", "log"];

/** Display fields shared by all preset specs (facade of `ArtifactOptions`). */
type ArtifactPresetOptions = {
  title?: string;
  description?: string;
};

export type ChartSpec = ArtifactPresetOptions & {
  /** default "line". */
  type?: ArtifactChartType;
  x: ArtifactField;
  /** Multiple = multiple series. */
  y: ArtifactField | ArtifactField[];
  /** The y axis, default "linear". */
  scale?: ArtifactChartScale;
  /** A reference line, taken from the **take field** entry of the first section. */
  baseline?: ArtifactField;
};

export type TableSpec = ArtifactPresetOptions & {
  columns: ArtifactField[];
  /** The identity field; entries with key replace the line. absence = append only. */
  key?: string;
};

export type MetricsSpec = ArtifactPresetOptions & {
  /** Each metric displays the latest value for that field across reported items. */
  metrics: ArtifactField[];
};

export type BoardSpec = ArtifactPresetOptions & {
  /** Card identifier field used for key-based upserts. */
  key: string;
  /** Status field determining column placement. */
  status: string;
  /** Order. Status items not in the list are placed at the end of the "Other" column. */
  columns: string[];
  /** Optional card title field displayed on each card. */
  cardTitle?: string;
  detail?: ArtifactField[];
};

export type ArtifactPresetKind = "chart" | "table" | "metrics" | "board";
export type ArtifactPresetSpec = ChartSpec | TableSpec | MetricsSpec | BoardSpec;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** not empty characters; spec All the field routes / The name must be it. */
function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * a `ArtifactField`. It can be a single line ("latencyMs") — the script writer will write this way
 * facade Type is not permitted but journal It may be in the old form, and it can be accepted here.
 */
function parseField(value: unknown): ArtifactField | undefined {
  const shorthand = readNonEmptyString(value);
  if (shorthand) {
    return { field: shorthand };
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const field = readNonEmptyString(value.field);
  if (!field) {
    return undefined;
  }
  const label = readNonEmptyString(value.label);
  const unit = readNonEmptyString(value.unit);
  return { field, ...(label ? { label } : {}), ...(unit ? { unit } : {}) };
}

/** a set of fields. Discard individual malformed entries permissively; only an entirely empty result is unrenderable. */
function parseFieldList(value: unknown): ArtifactField[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const fields = value
    .map(parseField)
    .filter((field): field is ArtifactField => field !== undefined);
  return fields.length > 0 ? fields : undefined;
}

function parseOptions(spec: Record<string, unknown>): ArtifactPresetOptions {
  const title = readNonEmptyString(spec.title);
  const description = readNonEmptyString(spec.description);
  return { ...(title ? { title } : {}), ...(description ? { description } : {}) };
}

function parseChartSpec(spec: Record<string, unknown>): ChartSpec | undefined {
  const x = parseField(spec.x);
  if (!x) {
    return undefined;
  }
  // Support both single field and list of fields for y-series, normalized into an array.
  const single = Array.isArray(spec.y) ? undefined : parseField(spec.y);
  const y = Array.isArray(spec.y) ? parseFieldList(spec.y) : single ? [single] : undefined;
  if (!y) {
    return undefined;
  }
  const type = CHART_TYPES.find((candidate) => candidate === spec.type) ?? "line";
  const scale = CHART_SCALES.find((candidate) => candidate === spec.scale) ?? "linear";
  const baseline = parseField(spec.baseline);
  return {
    ...parseOptions(spec),
    type,
    x,
    y,
    scale,
    ...(baseline ? { baseline } : {}),
  };
}

function parseTableSpec(spec: Record<string, unknown>): TableSpec | undefined {
  const columns = parseFieldList(spec.columns);
  if (!columns) {
    return undefined;
  }
  const key = readNonEmptyString(spec.key);
  return { ...parseOptions(spec), columns, ...(key ? { key } : {}) };
}

function parseMetricsSpec(spec: Record<string, unknown>): MetricsSpec | undefined {
  const metrics = parseFieldList(spec.metrics);
  if (!metrics) {
    return undefined;
  }
  return { ...parseOptions(spec), metrics };
}

function parseBoardSpec(spec: Record<string, unknown>): BoardSpec | undefined {
  const key = readNonEmptyString(spec.key);
  const status = readNonEmptyString(spec.status);
  if (!key || !status) {
    return undefined;
  }
  if (!Array.isArray(spec.columns)) {
    return undefined;
  }
  const columns = spec.columns
    .map(readNonEmptyString)
    .filter((column): column is string => column !== undefined);
  if (columns.length === 0) {
    return undefined;
  }
  const cardTitle = readNonEmptyString(spec.cardTitle);
  const detail = parseFieldList(spec.detail);
  return {
    ...parseOptions(spec),
    key,
    status,
    columns,
    ...(cardTitle ? { cardTitle } : {}),
    ...(detail ? { detail } : {}),
  };
}

/**
 * the wire on `unknown` spec to render into rendered forms;`undefined` = not rendered.
 *
 * Parts of unification (down therefore no need to go down again):`chart.y` All are groups,`chart.type` / `chart.scale`
 * Everything is worth, empty string / The empty line is absent.
 */
export function parseArtifactPresetSpec(
  kind: ArtifactPresetKind,
  spec: unknown,
): ArtifactPresetSpec | undefined {
  if (!isRecord(spec)) {
    return undefined;
  }
  switch (kind) {
    case "chart":
      return parseChartSpec(spec);
    case "table":
      return parseTableSpec(spec);
    case "metrics":
      return parseMetricsSpec(spec);
    case "board":
      return parseBoardSpec(spec);
    default:
      return undefined;
  }
}

/** `chart.y` After reading; and after analyzing spec It must be a number, here only type shortening. */
export function chartSeriesFields(spec: ChartSpec): ArtifactField[] {
  return Array.isArray(spec.y) ? spec.y : [spec.y];
}

/** Field Name on the Interface: Displayed `label` Priority, otherwise use the point path itself. */
export function artifactFieldLabel(field: ArtifactField): string {
  return field.label ?? field.field;
}
