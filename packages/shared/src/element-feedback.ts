// Element feedback (specs/element-feedback.md): review comment anchors on one element of a local
// file (a text range, a sheet cell, a slide object or an image region), the element snapshot the
// host extracts from the current file, and the pure resolution of an anchor against that snapshot.
// Runtime-validated; browser-safe (no Node imports).
import { z } from "zod";
import { elementNotebookSnapshotSchema } from "./element-feedback-notebook-schema.js";
import { MARKUP_ELEMENT_ID_PATTERN, formatMediaTime } from "./element-feedback-markup.js";
import { ELEMENT_CELL_FINGERPRINT_PATTERN, elementCellColumn, elementCellFingerprint, elementCellLabelCount, elementCellRow } from "./element-feedback-cell.js";
// Re-exported so the package index stays within its line budget.
export * from "./element-feedback-markup.js";
export * from "./element-feedback-cell.js";

export const ELEMENT_FEEDBACK_CONTEXT_CHARS = 64;
/** The nearest context characters that must still match for a unique quote to count as moved. */
export const ELEMENT_FEEDBACK_NEAR_CONTEXT_CHARS = 16;
/** The quote and its matching near context together must be at least this long to count as moved. */
export const ELEMENT_FEEDBACK_MOVED_MIN_CHARS = 24;
export const ELEMENT_FEEDBACK_QUOTE_MAX_CHARS = 2_000;
export const ELEMENT_FEEDBACK_VALUE_MAX_CHARS = 2_000;
export const ELEMENT_FEEDBACK_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const ELEMENT_FEEDBACK_TEXT_MAX_CHARS = 2_000_000;
export const ELEMENT_FEEDBACK_IMAGE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
export const ELEMENT_FEEDBACK_UNSUPPORTED_MESSAGE =
  "Element feedback supports Markdown, text, Word, Excel, CSV, TSV, Jupyter notebook, PDF, PowerPoint, HTML, SVG, image, audio and video files.";
export const ELEMENT_FEEDBACK_MARKUP_SOURCE_MAX_CHARS = 2_000_000;

export const elementDocumentKindSchema = z.enum(["text", "docx", "xlsx", "pptx", "image", "markup", "media", "notebook", "pdf"]);
export type ElementDocumentKind = z.infer<typeof elementDocumentKindSchema>;

const TEXT_EXTENSIONS = [".md", ".markdown", ".txt"];
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp"];
const MARKUP_EXTENSIONS = [".html", ".htm", ".svg"];
const MEDIA_EXTENSIONS = [".wav", ".mp4", ".m4a", ".mov"];
const TABLE_EXTENSIONS = [".csv", ".tsv"];
const NOTEBOOK_EXTENSIONS = [".ipynb"];
const PDF_EXTENSIONS = [".pdf"];

/** The element kind of a file by its extension, or null when element feedback does not support it. */
export function elementDocumentKindForPath(path: string): ElementDocumentKind | null {
  const lower = path.toLowerCase();
  if (TEXT_EXTENSIONS.some((extension) => lower.endsWith(extension))) return "text";
  if (IMAGE_EXTENSIONS.some((extension) => lower.endsWith(extension))) return "image";
  if (MARKUP_EXTENSIONS.some((extension) => lower.endsWith(extension))) return "markup";
  if (MEDIA_EXTENSIONS.some((extension) => lower.endsWith(extension))) return "media";
  if (PDF_EXTENSIONS.some((extension) => lower.endsWith(extension))) return "pdf";
  if (NOTEBOOK_EXTENSIONS.some((extension) => lower.endsWith(extension))) return "notebook";
  if (lower.endsWith(".docx")) return "docx";
  if (lower.endsWith(".xlsx") || TABLE_EXTENSIONS.some((extension) => lower.endsWith(extension))) return "xlsx";
  if (lower.endsWith(".pptx")) return "pptx";
  return null;
}

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const fractionSchema = z.number().min(0).max(1);
export const ELEMENT_CELL_REFERENCE_PATTERN = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/u;

export const elementTargetSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text"),
      quote: z.string().min(1).max(ELEMENT_FEEDBACK_QUOTE_MAX_CHARS),
      prefix: z.string().max(ELEMENT_FEEDBACK_CONTEXT_CHARS),
      suffix: z.string().max(ELEMENT_FEEDBACK_CONTEXT_CHARS),
      start: z.number().int().min(0).max(ELEMENT_FEEDBACK_TEXT_MAX_CHARS),
      /** How often the quote occurred in the whole text when the anchor was made (absent: unknown). */
      occurrences: z.number().int().min(1).max(1_000).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("cell"),
      sheet: z.string().min(1).max(256),
      cell: z.string().regex(ELEMENT_CELL_REFERENCE_PATTERN),
      /** Bottom-right cell of a rectangle; `cell` is then its top-left and `value` the rectangle's text (rows by newline, cells by tab). */
      endCell: z.string().regex(ELEMENT_CELL_REFERENCE_PATTERN).optional(),
      value: z.string().max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
      rowKey: z.string().min(1).max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS).optional(),
      columnKey: z.string().min(1).max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS).optional(),
      /** Hashes of the cell's row and column (absent: an anchor made before keys were checked for uniqueness). */
      rowFingerprint: z.string().regex(ELEMENT_CELL_FINGERPRINT_PATTERN).optional(),
      columnFingerprint: z.string().regex(ELEMENT_CELL_FINGERPRINT_PATTERN).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("slideObject"),
      slideId: z.string().regex(/^[0-9]{1,10}$/u),
      slideIndex: z.number().int().min(0).max(10_000),
      objectId: z.string().regex(/^[0-9]{1,10}$/u),
      objectName: z.string().max(256),
      objectType: z.string().max(32),
      text: z.string().max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      type: z.literal("imageRegion"),
      imageSha256: sha256Schema,
      width: z.number().int().min(0).max(1_000_000),
      height: z.number().int().min(0).max(1_000_000),
      x: fractionSchema,
      y: fractionSchema,
      w: fractionSchema,
      h: fractionSchema,
    })
    .strict()
    .refine((region) => region.w > 0 && region.h > 0 && region.x + region.w <= 1.000001 && region.y + region.h <= 1.000001, {
      message: "The region must have a size and stay inside the image.",
    }),
  z
    .object({
      type: z.literal("markupElement"),
      /** The element's `id` attribute: the only identity used (never position or screen coordinates). */
      elementId: z.string().regex(MARKUP_ELEMENT_ID_PATTERN),
      tag: z.string().min(1).max(64),
      text: z.string().max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      type: z.literal("pdfRegion"),
      /** SHA-256 of the PDF when the comment was made; the region is only trusted for the same bytes. */
      pdfSha256: sha256Schema,
      /** 1-based page. */
      page: z.number().int().min(1).max(100_000),
      x: fractionSchema,
      y: fractionSchema,
      w: fractionSchema,
      h: fractionSchema,
    })
    .strict()
    .refine((region) => region.w > 0 && region.h > 0 && region.x + region.w <= 1.000001 && region.y + region.h <= 1.000001, {
      message: "The region must have a size and stay inside the page.",
    }),
  z
    .object({
      type: z.literal("notebookCell"),
      /** The cell's id (`cell-<index>` for notebooks without ids). */
      cellId: z.string().min(1).max(256),
      cellKind: z.enum(["markdown", "code", "raw"]),
      source: z.string().max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      type: z.literal("timeRange"),
      mediaSha256: sha256Schema,
      durationMs: z.number().int().min(0).max(86_400_000),
      startMs: z.number().int().min(0).max(86_400_000),
      endMs: z.number().int().min(0).max(86_400_000),
    })
    .strict()
    .refine((range) => range.endMs >= range.startMs && (range.durationMs === 0 || range.endMs <= range.durationMs), {
      message: "The time range must end after it starts and stay inside the media.",
    }),
]);
export type ElementTarget = z.infer<typeof elementTargetSchema>;
export type TextElementTarget = Extract<ElementTarget, { type: "text" }>;
export type CellElementTarget = Extract<ElementTarget, { type: "cell" }>;
export type SlideObjectElementTarget = Extract<ElementTarget, { type: "slideObject" }>;
export type ImageRegionElementTarget = Extract<ElementTarget, { type: "imageRegion" }>;
export type MarkupElementTarget = Extract<ElementTarget, { type: "markupElement" }>;
export type PdfRegionElementTarget = Extract<ElementTarget, { type: "pdfRegion" }>;
export type NotebookCellElementTarget = Extract<ElementTarget, { type: "notebookCell" }>;
export type TimeRangeElementTarget = Extract<ElementTarget, { type: "timeRange" }>;

const TARGET_TYPE_FOR_KIND: Record<ElementDocumentKind, ElementTarget["type"]> = {
  text: "text",
  docx: "text",
  xlsx: "cell",
  pptx: "slideObject",
  image: "imageRegion",
  markup: "markupElement",
  media: "timeRange",
  notebook: "notebookCell",
  pdf: "pdfRegion",
};

export const elementAnchorFields = {
  kind: z.literal("element"),
  path: z.string().trim().min(1).max(1_024),
  documentKind: elementDocumentKindSchema,
  documentSha256: sha256Schema,
  target: elementTargetSchema,
};

// ---------------------------------------------------------------------------------------------
// Snapshots: what the host extracts from the current file
// ---------------------------------------------------------------------------------------------

export const elementSnapshotSchema = z
  .object({
    path: z.string(),
    kind: elementDocumentKindSchema,
    sha256: sha256Schema,
    text: z.string().optional(),
    sheets: z
      .array(
        z
          .object({
            name: z.string(),
            cells: z.record(z.string(), z.string()),
            /** Non-empty cells past the snapshot's row or column limit were left out. */
            truncated: z.literal(true).optional(),
          })
          .strict(),
      )
      .optional(),
    slides: z
      .array(
        z
          .object({
            slideId: z.string(),
            index: z.number().int().min(0),
            objects: z.array(
              z.object({ id: z.string(), name: z.string(), type: z.string(), text: z.string() }).strict(),
            ),
          })
          .strict(),
      )
      .optional(),
    image: z
      .object({
        width: z.number().int().min(0),
        height: z.number().int().min(0),
        mediaType: z.string(),
        /** The image bytes for the feedback pane, when the image is at most 8 MiB. */
        previewBase64: z.string().optional(),
      })
      .strict()
      .optional(),
    /** HTML/SVG: every element with an id, and the source for the preview. */
    elements: z.array(z.object({ id: z.string(), tag: z.string(), text: z.string() }).strict()).optional(),
    markup: z.object({ mediaType: z.string(), source: z.string().max(ELEMENT_FEEDBACK_MARKUP_SOURCE_MAX_CHARS) }).strict().optional(),
    /** PDF: the byte size and, when at most 8 MiB, the bytes for the viewer. */
    pdf: z.object({ bytes: z.number().int().min(0), previewBase64: z.string().optional() }).strict().optional(),
    /** Jupyter notebook: its cells with sanitized, size-bounded outputs. */
    notebook: elementNotebookSnapshotSchema.optional(),
    /** Audio/video: the duration and, when at most 8 MiB, the bytes for the player. */
    media: z
      .object({ durationMs: z.number().int().min(0), mediaType: z.string(), previewBase64: z.string().optional() })
      .strict()
      .optional(),
  })
  .strict();
export type ElementSnapshot = z.infer<typeof elementSnapshotSchema>;

// ---------------------------------------------------------------------------------------------
// Building targets
// ---------------------------------------------------------------------------------------------

/** A text target for `text.slice(start, end)`; throws a user-facing error for an empty or too long selection. */
export function buildTextTarget(text: string, start: number, end: number): TextElementTarget {
  const from = Math.max(0, Math.min(start, end));
  const to = Math.min(text.length, Math.max(start, end));
  const quote = text.slice(from, to);
  if (!quote.trim()) throw new Error("Select some text first.");
  if (quote.length > ELEMENT_FEEDBACK_QUOTE_MAX_CHARS) throw new Error("Select at most 2,000 characters.");
  return textTargetAt(text, from, to);
}

/** How often `quote` occurs in `text` (overlapping occurrences count; at most `limit`). */
export function countTextOccurrences(text: string, quote: string, limit = 1_000): number {
  if (!quote) return 0;
  let count = 0;
  let index = text.indexOf(quote);
  while (index >= 0 && count < limit) {
    count += 1;
    index = text.indexOf(quote, index + 1);
  }
  return count;
}

/** The text target for `text.slice(from, to)` with its context and occurrence count. */
export function textTargetAt(text: string, from: number, to: number): TextElementTarget {
  const quote = text.slice(from, to);
  return {
    type: "text",
    quote,
    prefix: text.slice(Math.max(0, from - ELEMENT_FEEDBACK_CONTEXT_CHARS), from),
    suffix: text.slice(to, to + ELEMENT_FEEDBACK_CONTEXT_CHARS),
    start: from,
    occurrences: Math.max(1, countTextOccurrences(text, quote)),
  };
}

/**
 * A cell target with its row key (column A of the row) and column key (row 1 of the column), each
 * only when it is unique in the sheet, and the fingerprints of its row and column. A dimension
 * without a unique key is anchored by position and checked with its fingerprint. A truncated sheet
 * never gets keys: a duplicate label past the snapshot limit cannot be seen.
 */
export function buildCellTarget(sheet: { name: string; cells: Record<string, string>; truncated?: true }, cell: string): CellElementTarget {
  const reference = cell.toUpperCase();
  if (!ELEMENT_CELL_REFERENCE_PATTERN.test(reference)) throw new Error("That is not a cell reference.");
  const column = elementCellColumn(reference);
  const row = elementCellRow(reference);
  const rowLabel = column !== "A" ? sheet.cells[`A${row}`] : undefined;
  const columnLabel = row !== 1 ? sheet.cells[`${column}1`] : undefined;
  const keyed = sheet.truncated !== true;
  const rowKey = keyed && rowLabel && elementCellLabelCount(sheet.cells, "row", rowLabel) === 1 ? rowLabel : undefined;
  const columnKey = keyed && columnLabel && elementCellLabelCount(sheet.cells, "column", columnLabel) === 1 ? columnLabel : undefined;
  return {
    type: "cell",
    sheet: sheet.name,
    cell: reference,
    value: (sheet.cells[reference] ?? "").slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
    ...(rowKey ? { rowKey: rowKey.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS) } : {}),
    ...(columnKey ? { columnKey: columnKey.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS) } : {}),
    rowFingerprint: elementCellFingerprint(sheet.cells, "row", reference),
    columnFingerprint: elementCellFingerprint(sheet.cells, "column", reference),
  };
}

export function buildSlideObjectTarget(
  slide: ElementSnapshotSlide,
  objectId: string,
): SlideObjectElementTarget {
  const object = slide.objects.find((entry) => entry.id === objectId);
  if (!object) throw new Error("That object is not on the slide.");
  return {
    type: "slideObject",
    slideId: slide.slideId,
    slideIndex: slide.index,
    objectId: object.id,
    objectName: object.name.slice(0, 256),
    objectType: object.type.slice(0, 32),
    text: object.text.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
  };
}

export type ElementSnapshotSlide = NonNullable<ElementSnapshot["slides"]>[number];

/** A region target; fractions are clamped into the image and rounded to 4 decimals. */
export function buildImageRegionTarget(
  snapshot: ElementSnapshot,
  region: { x: number; y: number; w: number; h: number },
): ImageRegionElementTarget {
  if (snapshot.kind !== "image" || !snapshot.image) throw new Error("This file is not an image.");
  const round = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000;
  const x = round(region.x);
  const y = round(region.y);
  const w = round(Math.min(region.w, 1 - x));
  const h = round(Math.min(region.h, 1 - y));
  if (!(w > 0 && h > 0)) throw new Error("Draw a region on the image first.");
  return { type: "imageRegion", imageSha256: snapshot.sha256, width: snapshot.image.width, height: snapshot.image.height, x, y, w, h };
}

/** A target for the markup element with this id; throws when the id is missing or not unique. */
export function buildMarkupElementTarget(snapshot: ElementSnapshot, elementId: string): MarkupElementTarget {
  const matches = (snapshot.elements ?? []).filter((element) => element.id === elementId);
  if (matches.length === 0) throw new Error("That element is not in the file.");
  if (matches.length > 1) throw new Error("More than one element has that id; give each element a unique id first.");
  const element = matches[0]!;
  return { type: "markupElement", elementId: element.id, tag: element.tag.slice(0, 64), text: element.text.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS) };
}

/** A time-range target in the media; times are rounded to milliseconds and kept inside the media. */
export function buildTimeRangeTarget(snapshot: ElementSnapshot, range: { startMs: number; endMs: number }): TimeRangeElementTarget {
  if (snapshot.kind !== "media" || !snapshot.media) throw new Error("This file is not audio or video.");
  const durationMs = snapshot.media.durationMs;
  const clamp = (value: number) => Math.round(Math.max(0, durationMs > 0 ? Math.min(durationMs, value) : value));
  const startMs = clamp(Math.min(range.startMs, range.endMs));
  const endMs = clamp(Math.max(range.startMs, range.endMs));
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) throw new Error("Set the start and end time first.");
  return { type: "timeRange", mediaSha256: snapshot.sha256, durationMs, startMs, endMs };
}

export function elementTargetMatchesKind(kind: ElementDocumentKind, target: ElementTarget): boolean {
  return TARGET_TYPE_FOR_KIND[kind] === target.type;
}

// ---------------------------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------------------------

export type ElementResolutionState = "current" | "moved" | "stale" | "deleted";

export interface ElementResolution {
  state: ElementResolutionState;
  /** One plain sentence for the comment's badge. */
  detail: string;
  /** The element as it is now, when it can be located without guessing (used by Re-anchor). */
  location?: ElementTarget;
}

export interface ElementAnchorLike {
  path: string;
  documentKind: ElementDocumentKind;
  documentSha256: string;
  target: ElementTarget;
}

export function elementPercentLabel(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

/** One short label for the element, for lists and messages. */
export function elementTargetLabel(target: ElementTarget): string {
  switch (target.type) {
    case "text":
      return `Text at character ${target.start + 1}`;
    case "cell":
      return target.endCell ? `${target.sheet}!${target.cell}:${target.endCell}` : `${target.sheet}!${target.cell}`;
    case "slideObject":
      return `Slide ${target.slideIndex + 1} · ${target.objectName || `${target.objectType} ${target.objectId}`}`;
    case "imageRegion":
      return `Region ${elementPercentLabel(target.x)},${elementPercentLabel(target.y)} ${elementPercentLabel(target.w)}×${elementPercentLabel(target.h)}`;
    case "markupElement":
      return `#${target.elementId} <${target.tag}>`;
    case "notebookCell":
      return `Notebook cell ${target.cellId}`;
    case "pdfRegion":
      return `Page ${target.page} · region ${elementPercentLabel(target.x)},${elementPercentLabel(target.y)} ${elementPercentLabel(target.w)}×${elementPercentLabel(target.h)}`;
    case "timeRange":
      return target.endMs > target.startMs
        ? `Time ${formatMediaTime(target.startMs)}–${formatMediaTime(target.endMs)}`
        : `Time ${formatMediaTime(target.startMs)}`;
  }
}

export function elementTargetContent(target: ElementTarget): string {
  switch (target.type) {
    case "text":
      return target.quote;
    case "cell":
      return target.value;
    case "slideObject":
      return target.text;
    case "imageRegion":
    case "pdfRegion":
    case "timeRange":
      return "";
    case "markupElement":
      return target.text;
    case "notebookCell":
      return target.source;
  }
}

export const elementCommentResolutionSchema = z
  .object({
    id: z.string().min(1).max(64),
    state: z.enum(["current", "moved", "stale", "deleted"]),
    detail: z.string().max(4_000),
    location: elementTargetSchema.optional(),
    /** SHA-256 of the file as it is now (absent when it cannot be read). */
    currentSha256: sha256Schema.optional(),
  })
  .strict();
export type ElementCommentResolution = z.infer<typeof elementCommentResolutionSchema>;
