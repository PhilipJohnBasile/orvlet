// Canvas files (specs/canvases.md, row 2708): a canvas is a `.orvdoc.json` living document the
// agent and the user edit together. Shared by the settings list and the transcript card. Pure
// helpers only; the settings card does the reading.

export const CANVAS_FILE_SUFFIX = ".orvdoc.json";
export const CANVAS_MAX_LISTED = 100;

export interface CanvasRow {
  path: string;
  title: string;
  tabs: number;
}

export interface CanvasCandidateFile {
  /** Absolute path of the file. */
  absolutePath: string;
  /** Project-relative path with / separators. */
  path: string;
  content: string | null;
}

/** The title and tab count of a canvas file; null when the content is not a living document. */
export function parseCanvasDocument(content: string): { title: string; tabs: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.tabs)) return null;
  const title =
    typeof record.title === "string" && record.title.trim().length > 0 ? record.title.trim() : "Canvas";
  return { title: title.slice(0, 200), tabs: record.tabs.length };
}

/** The canvas rows for the files read, sorted by title, capped; non-canvases are dropped. */
export function canvasRowsFromFiles(files: readonly CanvasCandidateFile[]): CanvasRow[] {
  const rows: CanvasRow[] = [];
  for (const file of files) {
    if (!file.path.endsWith(CANVAS_FILE_SUFFIX) || file.content === null) continue;
    const parsed = parseCanvasDocument(file.content);
    if (!parsed) continue;
    rows.push({ path: file.path, title: parsed.title, tabs: parsed.tabs });
  }
  rows.sort((left, right) => left.title.localeCompare(right.title) || left.path.localeCompare(right.path));
  return rows.slice(0, CANVAS_MAX_LISTED);
}

export interface CanvasView {
  status: "opened" | "listed" | "missing" | "refused";
  path: string;
  title: string;
  tabs: number;
  message?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The Canvas tool result as the row exposes it: an object or its JSON text; null when it is not one. */
export function parseCanvasView(output: unknown): CanvasView | null {
  let value = output;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  const status = value.status;
  if (status !== "opened" && status !== "listed" && status !== "missing" && status !== "refused") return null;
  const canvases = Array.isArray(value.canvases) ? value.canvases : [];
  const first = isRecord(canvases[0]) ? canvases[0] : undefined;
  const path = typeof first?.path === "string" ? first.path : "";
  const title = typeof first?.title === "string" ? first.title : "Canvas";
  const tabs = typeof first?.tabs === "number" ? first.tabs : 0;
  const message = typeof value.message === "string" ? value.message : undefined;
  return { status, path, title, tabs, ...(message ? { message } : {}) };
}
