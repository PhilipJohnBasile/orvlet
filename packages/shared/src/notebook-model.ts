// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Jupyter notebook model for the viewer (specs/notebook-viewer.md): parses an .ipynb document into
// cells with stable ids, chooses one safe output representation per output, strips ANSI escapes,
// sanitizes HTML outputs and diffs two notebooks cell by cell. Pure; browser-safe; never executes code.

export type NotebookCellKind = "markdown" | "code" | "raw";

export type NotebookOutput =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: "image/png" | "image/jpeg" | "image/gif"; base64: string }
  | { type: "svg"; source: string }
  | { type: "html"; html: string }
  | { type: "json"; text: string };

export interface NotebookCell {
  /** The cell's `id`, or `cell-<index>` for notebooks older than nbformat 4.5. */
  id: string;
  kind: NotebookCellKind;
  source: string;
  executionCount: number | null;
  outputs: NotebookOutput[];
}

export interface NotebookModel {
  language: string;
  cells: NotebookCell[];
}

export class NotebookParseError extends Error {}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

const ALLOWED_TAGS = new Set([
  "a", "abbr", "b", "blockquote", "br", "caption", "code", "col", "colgroup", "dd", "div", "dl", "dt", "em", "h1", "h2", "h3", "h4", "h5", "h6",
  "hr", "i", "img", "li", "ol", "p", "pre", "s", "small", "span", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul",
]);
const ALLOWED_ATTRIBUTES = new Set(["href", "src", "alt", "title", "colspan", "rowspan", "align"]);
const SAFE_URL = /^(?:https?:|mailto:|data:image\/(?:png|jpeg|gif);base64,|#|\/(?!\/))/iu;

/** Keeps only allow-listed tags and attributes; drops script, style, iframe and event handlers. */
export function sanitizeNotebookHtml(html: string): string {
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<(script|style|iframe|object|embed|svg|math|form|noscript|template)\b[\s\S]*?<\/\1\s*>/giu, "")
    .replace(/<(script|style|iframe|object|embed|svg|math|form|noscript|template)\b[^>]*>/giu, "");
  return withoutBlocks.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gu, (_match, slash: string, tag: string, rest: string) => {
    const name = tag.toLowerCase();
    if (!ALLOWED_TAGS.has(name)) return "";
    if (slash) return `</${name}>`;
    const attributes: string[] = [];
    for (const attribute of rest.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu)) {
      const key = attribute[1]!.toLowerCase();
      const value = attribute[2] ?? attribute[3] ?? attribute[4] ?? "";
      if (!ALLOWED_ATTRIBUTES.has(key)) continue;
      if ((key === "href" || key === "src") && !SAFE_URL.test(value.replace(/[\u0000- ]/gu, ""))) continue;
      attributes.push(`${key}="${value.replace(/"/gu, "&quot;")}"`);
    }
    return `<${name}${attributes.length ? ` ${attributes.join(" ")}` : ""}>`;
  });
}

function joinText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter((part): part is string => typeof part === "string").join("");
  return "";
}

/** One output chosen from a mime bundle, richest safe form first: image, SVG, HTML, JSON, text. */
export function chooseMimeOutput(data: Record<string, unknown>): NotebookOutput | null {
  for (const mediaType of ["image/png", "image/jpeg", "image/gif"] as const) {
    const base64 = joinText(data[mediaType]).replace(/\s+/gu, "");
    if (base64 && /^[A-Za-z0-9+/]+={0,2}$/u.test(base64)) return { type: "image", mediaType, base64 };
  }
  const svg = joinText(data["image/svg+xml"]);
  if (svg) return { type: "svg", source: svg };
  const html = joinText(data["text/html"]);
  if (html) return { type: "html", html: sanitizeNotebookHtml(html) };
  const json = data["application/json"];
  if (json !== undefined) return { type: "json", text: JSON.stringify(json, null, 2) ?? "" };
  const text = joinText(data["text/plain"]);
  return text ? { type: "text", text: stripAnsi(text) } : null;
}

function foldStreamFrames(text: string): string {
  return stripAnsi(text).replace(/\r\n/gu, "\n").split("\n").map((line) => {
    const frames = line.replace(/\r+$/u, "");
    return frames.slice(frames.lastIndexOf("\r") + 1);
  }).join("\n");
}

function outputOf(raw: unknown): NotebookOutput | null {
  if (!raw || typeof raw !== "object") return null;
  const output = raw as Record<string, unknown>;
  switch (output.output_type) {
    case "stream":
      return { type: "text", text: foldStreamFrames(joinText(output.text)) };
    case "error": {
      const trace = Array.isArray(output.traceback) && output.traceback.length > 0 ? output.traceback.join("\n") : `${String(output.ename ?? "Error")}: ${String(output.evalue ?? "")}`;
      return { type: "text", text: stripAnsi(trace) };
    }
    case "display_data":
    case "execute_result":
      return output.data && typeof output.data === "object" ? chooseMimeOutput(output.data as Record<string, unknown>) : null;
    default:
      return null;
  }
}

export function parseNotebook(json: string): NotebookModel {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new NotebookParseError("The file is not valid JSON.");
  }
  const root = parsed as { cells?: unknown; metadata?: { language_info?: { name?: unknown }; kernelspec?: { language?: unknown } } } | null;
  if (!root || typeof root !== "object" || !Array.isArray(root.cells)) throw new NotebookParseError("The file is not a Jupyter notebook.");
  const seen = new Set<string>();
  const cells = root.cells.flatMap((raw, index): NotebookCell[] => {
    if (!raw || typeof raw !== "object") return [];
    const cell = raw as Record<string, unknown>;
    const kind: NotebookCellKind = cell.cell_type === "markdown" ? "markdown" : cell.cell_type === "code" ? "code" : "raw";
    let id = typeof cell.id === "string" && cell.id ? cell.id : `cell-${index}`;
    if (seen.has(id)) id = `${id}-${index}`;
    seen.add(id);
    const outputs = Array.isArray(cell.outputs) ? cell.outputs.flatMap((entry) => outputOf(entry) ?? []) : [];
    return [{ id, kind, source: joinText(cell.source), executionCount: typeof cell.execution_count === "number" ? cell.execution_count : null, outputs }];
  });
  const language = root.metadata?.language_info?.name ?? root.metadata?.kernelspec?.language;
  return { language: typeof language === "string" ? language : "python", cells };
}

export type NotebookCellChange =
  | { type: "added"; id: string; after: NotebookCell }
  | { type: "removed"; id: string; before: NotebookCell }
  | { type: "source"; id: string; before: NotebookCell; after: NotebookCell }
  | { type: "outputs"; id: string; before: NotebookCell; after: NotebookCell }
  | { type: "unchanged"; id: string; after: NotebookCell };

/** Cell-by-cell diff by cell id: sources differ ("source"), only outputs differ ("outputs"), or the cell appears or disappears. */
export function diffNotebooks(before: NotebookModel, after: NotebookModel): NotebookCellChange[] {
  const previous = new Map(before.cells.map((cell) => [cell.id, cell]));
  const changes: NotebookCellChange[] = [];
  for (const cell of after.cells) {
    const old = previous.get(cell.id);
    previous.delete(cell.id);
    if (!old) changes.push({ type: "added", id: cell.id, after: cell });
    else if (old.source !== cell.source || old.kind !== cell.kind) changes.push({ type: "source", id: cell.id, before: old, after: cell });
    else if (JSON.stringify(old.outputs) !== JSON.stringify(cell.outputs)) changes.push({ type: "outputs", id: cell.id, before: old, after: cell });
    else changes.push({ type: "unchanged", id: cell.id, after: cell });
  }
  for (const [id, cell] of previous) changes.push({ type: "removed", id, before: cell });
  return changes;
}
