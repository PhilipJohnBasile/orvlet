// Direct edits on the design canvas (specs/design-mode.md, row 2890): change the text of, or remove, one element of a prototype's HTML
// source by its `id`. Pure and browser-safe. Only elements the element-feedback reader can find (an `id`) are touched, and only the
// requested element changes: the rest of the source is returned byte for byte.
import { escapeMarkupText, extractMarkupElementRanges } from "./element-feedback-markup.js";

export type DesignStyleProperties = { transform?: string; width?: string; height?: string };
export type DesignMarkupEdit = { type: "text"; text: string } | { type: "delete" } | { type: "style"; properties: DesignStyleProperties } | { type: "image-src"; src: string };

const PX = "-?\\d{1,5}(?:\\.\\d{1,2})?px";
const STYLE_VALUE_PATTERNS: Record<keyof DesignStyleProperties, RegExp> = {
  transform: new RegExp(`^translate\\(${PX}, ?${PX}\\)$`, "u"),
  width: /^\d{1,5}(?:\.\d{1,2})?px$/u,
  height: /^\d{1,5}(?:\.\d{1,2})?px$/u,
};

/** Keeps only move/resize properties with plain px values; anything else is refused so no arbitrary CSS reaches the source. */
export function sanitizeDesignStyleProperties(input: unknown): DesignStyleProperties {
  const out: DesignStyleProperties = {};
  if (!input || typeof input !== "object") throw new DesignMarkupEditError("There is no style change to apply.");
  for (const [name, value] of Object.entries(input as Record<string, unknown>)) {
    if (!(name in STYLE_VALUE_PATTERNS)) throw new DesignMarkupEditError("Only moving and resizing can be applied from the canvas.");
    if (typeof value !== "string" || value.length > 80 || !STYLE_VALUE_PATTERNS[name as keyof DesignStyleProperties].test(value)) throw new DesignMarkupEditError("That size or position is not valid.");
    out[name as keyof DesignStyleProperties] = value;
  }
  if (Object.keys(out).length === 0) throw new DesignMarkupEditError("There is no style change to apply.");
  return out;
}

/** Index of the `>` that closes the opening tag starting at `start`, skipping quoted attribute values; -1 when none. */
function openingTagEnd(source: string, start: number): number {
  let quote = "";
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) { if (ch === quote) quote = ""; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === ">") return i;
  }
  return -1;
}

/** Sets the given properties in the opening tag's style attribute, replacing same-named declarations and keeping the rest. */
export function applyStyleToOpeningTag(source: string, tagStart: number, properties: DesignStyleProperties): string {
  const end = openingTagEnd(source, tagStart);
  if (end < 0) throw new DesignMarkupEditError("That element could not be located.");
  const tag = source.slice(tagStart, end + 1);
  const css = (existing: string) => {
    const kept = existing.split(";").map((part) => part.trim()).filter((part) => part && !(part.split(":")[0]!.trim().toLowerCase() in properties));
    return [...kept, ...Object.entries(properties).map(([name, value]) => `${name}: ${value}`)].join("; ");
  };
  const attr = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(tag);
  if (attr) {
    const quote = attr[1] !== undefined ? '"' : "'";
    const next = tag.replace(attr[0], ` style=${quote}${css(attr[1] ?? attr[2] ?? "")}${quote}`);
    return `${source.slice(0, tagStart)}${next}${source.slice(end + 1)}`;
  }
  const insertAt = tag.endsWith("/>") ? tagStart + tag.length - 2 : end;
  const before = source.slice(0, insertAt).replace(/\s+$/u, "");
  return `${before} style="${css("")}"${source.slice(insertAt)}`;
}

export class DesignMarkupEditError extends Error {}

/** Largest source image (bytes) that can be embedded from the canvas. */
export const DESIGN_IMAGE_MAX_BYTES = 600 * 1024;
const IMAGE_DATA_URI = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/u;

/** Accepts only a base64 data URI of a png/jpeg/gif/webp image within the size cap; any other scheme or type is refused. */
export function validateDesignImageDataUri(src: unknown): string {
  const match = typeof src === "string" ? IMAGE_DATA_URI.exec(src) : null;
  if (!match) throw new DesignMarkupEditError("Only PNG, JPEG, GIF or WebP images can be placed on the canvas.");
  const base64 = match[2]!;
  if (base64.length % 4 !== 0) throw new DesignMarkupEditError("That image data is not valid.");
  const bytes = (base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
  if (bytes > DESIGN_IMAGE_MAX_BYTES) throw new DesignMarkupEditError("That image is larger than 600 KB; choose a smaller one.");
  return src as string;
}

/** Sets (or adds) the src attribute in the opening tag starting at `tagStart`. */
function setSrcInOpeningTag(source: string, tagStart: number, src: string): string {
  const end = openingTagEnd(source, tagStart);
  if (end < 0) throw new DesignMarkupEditError("That element could not be located.");
  const tag = source.slice(tagStart, end + 1);
  const attr = /\ssrc\s*=\s*(?:"[^"]*"|'[^']*')/iu.exec(tag);
  const next = attr ? tag.replace(attr[0], () => ` src="${src}"`) : tag.replace(/\s*\/?>$/u, (close) => ` src="${src}"${close.trimStart()}`);
  return `${source.slice(0, tagStart)}${next}${source.slice(end + 1)}`;
}

function findUnique(source: string, elementId: string) {
  const matches = extractMarkupElementRanges(source).filter((element) => element.id === elementId);
  if (matches.length === 0) throw new DesignMarkupEditError("That element is not in the file any more.");
  if (matches.length > 1) throw new DesignMarkupEditError("More than one element has that id; give each element a unique id first.");
  return matches[0]!;
}

/** Applies one edit to the element with this id and returns the new source. */
export function editDesignMarkupElement(source: string, elementId: string, edit: DesignMarkupEdit): string {
  const element = findUnique(source, elementId);
  if (edit.type === "style") {
    if (["html", "body", "head", "script", "style"].includes(element.tag)) throw new DesignMarkupEditError("That element cannot be moved or resized.");
    return applyStyleToOpeningTag(source, element.tagStart, sanitizeDesignStyleProperties(edit.properties));
  }
  if (edit.type === "image-src") {
    if (element.tag !== "img") throw new DesignMarkupEditError("Only an image can be replaced this way.");
    return setSrcInOpeningTag(source, element.tagStart, validateDesignImageDataUri(edit.src));
  }
  if (edit.type === "text") {
    if (element.contentStart < 0 || element.contentEnd < 0) throw new DesignMarkupEditError("That element has no text to edit.");
    if (element.hasChildElements) throw new DesignMarkupEditError("That element contains other elements; edit the text inside them.");
    if (element.tag === "script" || element.tag === "style") throw new DesignMarkupEditError("Scripts and styles cannot be edited on the canvas.");
    return `${source.slice(0, element.contentStart)}${escapeMarkupText(edit.text)}${source.slice(element.contentEnd)}`;
  }
  if (element.tag === "html" || element.tag === "body" || element.tag === "head") throw new DesignMarkupEditError("The page itself cannot be removed.");
  if (element.contentEnd < 0) {
    // A self-closing or void element ends at the first `>` after its opening tag.
    const end = source.indexOf(">", element.tagStart);
    if (end < 0) throw new DesignMarkupEditError("That element could not be located.");
    return `${source.slice(0, element.tagStart)}${source.slice(end + 1)}`;
  }
  const closeEnd = source.indexOf(">", element.contentEnd);
  if (closeEnd < 0) throw new DesignMarkupEditError("That element could not be located.");
  return `${source.slice(0, element.tagStart)}${source.slice(closeEnd + 1)}`;
}

const FORBIDDEN_PART_TAGS = /<\s*(?:script|iframe|object|embed)\b/iu;

/** The ids of the elements of a source that can be borrowed as a part (no page-level elements), in document order. */
export function listDesignMarkupPartIds(source: string): string[] {
  const ids = new Set<string>();
  for (const element of extractMarkupElementRanges(source)) if (!["html", "head", "body", "script", "style"].includes(element.tag)) ids.add(element.id);
  return [...ids];
}

function outerRange(source: string, element: ReturnType<typeof findUnique>): { start: number; end: number } {
  if (element.contentEnd < 0) {
    const end = source.indexOf(">", element.tagStart);
    if (end < 0) throw new DesignMarkupEditError("That element could not be located.");
    return { start: element.tagStart, end: end + 1 };
  }
  const closeEnd = source.indexOf(">", element.contentEnd);
  if (closeEnd < 0) throw new DesignMarkupEditError("That element could not be located.");
  return { start: element.tagStart, end: closeEnd + 1 };
}

/**
 * Replaces the base element with this id by the same-id element of a variant (its outerHTML). Both ids must be unique, page-level and
 * script elements are refused, and a part containing a script, frame, object or embed is refused. The rest of the base is unchanged.
 */
export function replaceDesignMarkupElement(baseSource: string, variantSource: string, elementId: string): string {
  const target = findUnique(baseSource, elementId);
  const part = findUnique(variantSource, elementId);
  for (const tag of [target.tag, part.tag]) if (["html", "head", "body", "script", "style"].includes(tag)) throw new DesignMarkupEditError("That element cannot be replaced from a variant.");
  const range = outerRange(variantSource, part);
  const html = variantSource.slice(range.start, range.end);
  if (FORBIDDEN_PART_TAGS.test(html)) throw new DesignMarkupEditError("A part with a script, frame, object or embed is not brought in.");
  const at = outerRange(baseSource, target);
  return `${baseSource.slice(0, at.start)}${html}${baseSource.slice(at.end)}`;
}
