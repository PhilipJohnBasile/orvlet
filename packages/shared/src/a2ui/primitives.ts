// Tool-card primitives of A2UI surfaces (specs/a2ui-surfaces.md, "Tool-card primitives"): pure
// validation that refuses misuse with a field path. No I/O, network or DOM.
import { A2UI_COMPONENT_ID } from "./types.js";
import { getA2uiValue, isA2uiRecord, formatA2uiPointer, resolveA2uiPath, resolveA2uiString, type A2uiEvalContext, type A2uiJson } from "./values.js";

export const A2UI_PRIMITIVE_COMPONENTS = ["Accordion", "Carousel", "Tag", "Badge", "Callout", "ToolImage", "DataTable"] as const;
const PRIMITIVES = new Set<string>(A2UI_PRIMITIVE_COMPONENTS);
export const isA2uiPrimitiveComponent = (name: string): boolean => PRIMITIVES.has(name);

export const A2UI_MAX_PRIMITIVE_ITEMS = 20;
export const A2UI_MAX_TABLE_ROWS = 200;
export const A2UI_MAX_TABLE_COLUMNS = 12;
export const A2UI_TAG_TONES = ["neutral", "info", "success", "warning", "danger"] as const;
export const A2UI_CALLOUT_TONES = ["info", "success", "warning", "danger"] as const;
const COLUMN_KEY = /^[A-Za-z0-9_.-]{1,64}$/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PROJECT_IMAGE = /\.(?:png|jpe?g|gif|webp)$/iu;
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/u;
export const A2UI_MAX_TOOL_IMAGE_CHARS = 700_000;

export interface A2uiTableColumn {
  key: string;
  title: string;
  editable: boolean;
}

export interface A2uiTable {
  /** Pointer segments of the bound list. */
  segments: string[];
  rows: Array<Record<string, A2uiJson>>;
  columns: A2uiTableColumn[];
}

export type A2uiToolImage = { kind: "data"; url: string } | { kind: "project"; path: string };

export type A2uiPrimitiveCheck =
  | { ok: true; table?: A2uiTable; image?: A2uiToolImage }
  | { ok: false; path: string; reason: string };

const refuse = (id: string, field: string, reason: string): A2uiPrimitiveCheck => ({ ok: false, path: `components.${id}.${field}`, reason });

/** Pointer a table cell writes to: `<list>/<row>/<key>`. */
export function a2uiTableCellPointer(segments: readonly string[], row: number, key: string): string | null {
  if (!COLUMN_KEY.test(key) || FORBIDDEN_KEYS.has(key) || !Number.isInteger(row) || row < 0) return null;
  return formatA2uiPointer([...segments, String(row), key]);
}

/** A `data:` image or a project image path; anything else is refused with the reason. */
export function classifyA2uiToolImage(raw: string): A2uiToolImage | { kind: "refused"; reason: string } {
  const url = raw.trim();
  if (!url) return { kind: "refused", reason: "needs an image address" };
  if (DATA_IMAGE.test(url)) return url.length <= A2UI_MAX_TOOL_IMAGE_CHARS ? { kind: "data", url } : { kind: "refused", reason: "the embedded image is too large" };
  if (/^[a-z][a-z0-9+.-]*:/iu.test(url) || url.startsWith("//")) return { kind: "refused", reason: "remote images are not loaded here; use a data: image or a project file" };
  if (url.includes("\0") || url.length > 1_000) return { kind: "refused", reason: "not a usable project file path" };
  if (!PROJECT_IMAGE.test(url)) return { kind: "refused", reason: "only PNG, JPEG, GIF or WebP project files are shown" };
  return { kind: "project", path: url };
}

function checkItems(id: string, props: Record<string, unknown>, field: "items" | "slides", titleRequired: boolean): A2uiPrimitiveCheck {
  const list = props[field];
  if (!Array.isArray(list)) return refuse(id, field, `needs a list of ${field}`);
  if (list.length === 0) return refuse(id, field, `needs at least one of ${field}`);
  if (list.length > A2UI_MAX_PRIMITIVE_ITEMS) return refuse(id, field, `has more than ${A2UI_MAX_PRIMITIVE_ITEMS} entries`);
  for (const [index, item] of list.entries()) {
    if (!isA2uiRecord(item)) return refuse(id, `${field}.${index}`, "must be an object");
    if (typeof item.child !== "string" || !A2UI_COMPONENT_ID.test(item.child)) return refuse(id, `${field}.${index}.child`, "needs a component id");
    if (titleRequired && (item.title === undefined || item.title === null || item.title === "")) return refuse(id, `${field}.${index}.title`, "needs a title");
    if (item.title !== undefined && typeof item.title !== "string" && !isA2uiRecord(item.title)) return refuse(id, `${field}.${index}.title`, "must be text or a binding");
  }
  return { ok: true };
}

function checkTable(id: string, props: Record<string, unknown>, context: A2uiEvalContext): A2uiPrimitiveCheck {
  const rowsProp = props.rows;
  if (!isA2uiRecord(rowsProp) || typeof rowsProp.path !== "string") return refuse(id, "rows", "must be a {path} binding to a list of records");
  const segments = resolveA2uiPath(rowsProp.path, context.base);
  if (!segments) return refuse(id, "rows.path", "is not a valid JSON Pointer");
  const list = getA2uiValue(context.model, segments);
  if (!Array.isArray(list)) return refuse(id, "rows", `must resolve to a list of records, but ${formatA2uiPointer(segments)} is ${list === undefined ? "missing" : list === null ? "null" : typeof list}`);
  if (list.length > A2UI_MAX_TABLE_ROWS) return refuse(id, "rows", `has more than ${A2UI_MAX_TABLE_ROWS} rows`);
  for (const [index, row] of list.entries()) if (!isA2uiRecord(row)) return refuse(id, `rows/${index}`, "is not a record");
  if (!Array.isArray(props.columns)) return refuse(id, "columns", "needs a list of columns");
  if (props.columns.length === 0) return refuse(id, "columns", "needs at least one column");
  if (props.columns.length > A2UI_MAX_TABLE_COLUMNS) return refuse(id, "columns", `has more than ${A2UI_MAX_TABLE_COLUMNS} columns`);
  const columns: A2uiTableColumn[] = [];
  for (const [index, raw] of props.columns.entries()) {
    if (!isA2uiRecord(raw)) return refuse(id, `columns.${index}`, "must be an object");
    if (typeof raw.key !== "string" || !COLUMN_KEY.test(raw.key) || FORBIDDEN_KEYS.has(raw.key)) return refuse(id, `columns.${index}.key`, "needs a plain key of letters, digits, _ . or -");
    if (columns.some((column) => column.key === raw.key)) return refuse(id, `columns.${index}.key`, "is a duplicate column key");
    if (raw.title !== undefined && typeof raw.title !== "string") return refuse(id, `columns.${index}.title`, "must be text");
    if (raw.editable !== undefined && typeof raw.editable !== "boolean") return refuse(id, `columns.${index}.editable`, "must be true or false");
    columns.push({ key: raw.key, title: typeof raw.title === "string" && raw.title ? raw.title.slice(0, 100) : raw.key, editable: raw.editable === true });
  }
  return { ok: true, table: { segments, rows: list as Array<Record<string, A2uiJson>>, columns } };
}

/** Validates one primitive; the first problem is returned with its field path. */
export function checkA2uiPrimitive(name: string, id: string, props: Record<string, unknown>, context: A2uiEvalContext): A2uiPrimitiveCheck {
  switch (name) {
    case "Accordion": {
      if (props.multiple !== undefined && typeof props.multiple !== "boolean") return refuse(id, "multiple", "must be true or false");
      return checkItems(id, props, "items", true);
    }
    case "Carousel":
      return checkItems(id, props, "slides", false);
    case "Tag":
    case "Badge":
      if (props.text === undefined || props.text === null || props.text === "") return refuse(id, "text", "needs text");
      if (props.tone !== undefined && !(A2UI_TAG_TONES as readonly unknown[]).includes(props.tone)) return refuse(id, "tone", `must be one of ${A2UI_TAG_TONES.join(", ")}`);
      return { ok: true };
    case "Callout":
      if (props.text === undefined || props.text === null || props.text === "") return refuse(id, "text", "needs text");
      if (props.tone !== undefined && !(A2UI_CALLOUT_TONES as readonly unknown[]).includes(props.tone)) return refuse(id, "tone", `must be one of ${A2UI_CALLOUT_TONES.join(", ")}`);
      return { ok: true };
    case "ToolImage": {
      if (props.url === undefined) return refuse(id, "url", "needs a data: image or project file address");
      const image = classifyA2uiToolImage(resolveA2uiString(props.url, context));
      return image.kind === "refused" ? refuse(id, "url", image.reason) : { ok: true, image };
    }
    case "DataTable":
      return checkTable(id, props, context);
    default:
      return { ok: true };
  }
}
