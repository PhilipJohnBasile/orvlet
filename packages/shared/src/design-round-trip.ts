// Local design document round trip (specs/design-round-trip-row-1528.md): export an HTML/SVG
// source to an editable design document whose elements carry stable ids mapped to source
// offsets, review edits as a design revision, and apply an accepted revision back to exactly the
// mapped source. A revision based on a stale source hash is refused. Pure apart from hashing;
// the caller reads and writes files. Node only (through element-snapshot's hash).
import { escapeMarkupText, extractMarkupElementRanges, type MarkupElementRange } from "./element-feedback-markup.js";
import { sha256Hex } from "./element-snapshot.js";

export class DesignRoundTripError extends Error {}

export const DESIGN_DOCUMENT_FORMAT = "orvlet-design-document/1";
export const DESIGN_REVISION_FORMAT = "orvlet-design-revision/1";

export interface DesignElement {
  id: string;
  tag: string;
  text: string;
  /** Inline `style` properties, in source order. */
  style: ReadonlyArray<{ property: string; value: string }>;
  /** Whether the element holds only text, so a revision may replace its text. */
  editableText: boolean;
  source: { tagStart: number; contentStart: number; contentEnd: number };
}

export interface DesignDocument {
  format: typeof DESIGN_DOCUMENT_FORMAT;
  sourcePath: string;
  sourceSha256: string;
  elements: DesignElement[];
}

export interface DesignElementChange {
  elementId: string;
  text?: string;
  /** Property to new value; a null value removes the property. */
  style?: ReadonlyArray<{ property: string; value: string | null }>;
}

export interface DesignRevision {
  format: typeof DESIGN_REVISION_FORMAT;
  sourcePath: string;
  baseSha256: string;
  changes: DesignElementChange[];
}

function fail(message: string): never {
  throw new DesignRoundTripError(message);
}

const STYLE_ATTRIBUTE = /(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)')/iu;

function parseStyle(raw: string | undefined): Array<{ property: string; value: string }> {
  if (!raw) return [];
  const out: Array<{ property: string; value: string }> = [];
  for (const part of raw.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const property = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim();
    if (property && value) out.push({ property, value });
  }
  return out;
}

function serializeStyle(style: ReadonlyArray<{ property: string; value: string }>): string {
  return style.map((entry) => `${entry.property}: ${entry.value}`).join("; ");
}

/** The opening tag's text and its style attribute value, when the element has one. */
function openingTag(source: string, element: MarkupElementRange): { tag: string; styleValue?: string; styleValueStart?: number; styleValueEnd?: number } {
  const end = element.contentStart >= 0 ? element.contentStart : source.indexOf(">", element.tagStart) + 1;
  const tag = source.slice(element.tagStart, end);
  const match = STYLE_ATTRIBUTE.exec(tag);
  if (!match) return { tag };
  const value = match[1] ?? match[2] ?? "";
  const valueOffset = match.index + match[0].indexOf(value);
  return { tag, styleValue: value, styleValueStart: element.tagStart + valueOffset, styleValueEnd: element.tagStart + valueOffset + value.length };
}

export function exportDesignDocument(sourcePath: string, source: string): DesignDocument {
  const ranges = extractMarkupElementRanges(source);
  const seen = new Set<string>();
  const elements = ranges.map((range) => {
    if (seen.has(range.id)) fail(`More than one element has the id "${range.id}"; a design element id must resolve to one source location.`);
    seen.add(range.id);
    return {
      id: range.id,
      tag: range.tag,
      text: range.text,
      style: parseStyle(openingTag(source, range).styleValue),
      editableText: range.contentStart >= 0 && !range.hasChildElements,
      source: { tagStart: range.tagStart, contentStart: range.contentStart, contentEnd: range.contentEnd },
    } satisfies DesignElement;
  });
  return {
    format: DESIGN_DOCUMENT_FORMAT,
    sourcePath,
    sourceSha256: sha256Hex(new TextEncoder().encode(source)),
    elements,
  };
}

export function createDesignRevision(document: DesignDocument, changes: readonly DesignElementChange[]): DesignRevision {
  if (document.format !== DESIGN_DOCUMENT_FORMAT) fail("That is not an Orvlet design document.");
  if (changes.length === 0) fail("A design revision needs at least one change.");
  const byId = new Map(document.elements.map((element) => [element.id, element]));
  const seen = new Set<string>();
  for (const change of changes) {
    const element = byId.get(change.elementId) ?? fail(`The design document has no element #${change.elementId}.`);
    if (seen.has(change.elementId)) fail(`The element #${change.elementId} is changed twice; combine the changes.`);
    seen.add(change.elementId);
    if (change.text !== undefined && !element.editableText) {
      fail(`The element #${change.elementId} contains other elements; change an element that holds only text.`);
    }
    if (change.text === undefined && (change.style === undefined || change.style.length === 0)) {
      fail(`The change for #${change.elementId} changes nothing.`);
    }
    for (const entry of change.style ?? []) {
      if (!/^[a-z][a-z0-9-]*$/u.test(entry.property)) fail(`"${entry.property}" is not a style property name.`);
      if (entry.value !== null && /[";{}]/u.test(entry.value)) fail(`The style value for ${entry.property} contains a character that cannot be written inline.`);
    }
  }
  return {
    format: DESIGN_REVISION_FORMAT,
    sourcePath: document.sourcePath,
    baseSha256: document.sourceSha256,
    changes: changes.map((change) => ({ ...change, ...(change.style ? { style: [...change.style] } : {}) })),
  };
}

function mergedStyle(
  current: ReadonlyArray<{ property: string; value: string }>,
  change: ReadonlyArray<{ property: string; value: string | null }>,
): Array<{ property: string; value: string }> {
  const out = current.map((entry) => ({ ...entry }));
  for (const entry of change) {
    const at = out.findIndex((candidate) => candidate.property === entry.property);
    if (entry.value === null) {
      if (at >= 0) out.splice(at, 1);
    } else if (at >= 0) {
      out[at] = { property: entry.property, value: entry.value };
    } else {
      out.push({ property: entry.property, value: entry.value });
    }
  }
  return out;
}

export interface AppliedDesignRevision {
  source: string;
  sha256: string;
  /** Element ids whose source changed, in revision order. */
  applied: string[];
}

export function applyDesignRevision(source: string, revision: DesignRevision): AppliedDesignRevision {
  if (revision.format !== DESIGN_REVISION_FORMAT) fail("That is not an Orvlet design revision.");
  const currentSha256 = sha256Hex(new TextEncoder().encode(source));
  if (currentSha256 !== revision.baseSha256.toLowerCase()) {
    fail(
      `The source changed since this design revision was made: its SHA-256 is ${currentSha256}, not ${revision.baseSha256}. Nothing was applied. Export the design document again and re-make the revision.`,
    );
  }
  const before = exportDesignDocument(revision.sourcePath, source);
  const ranges = new Map(extractMarkupElementRanges(source).map((range) => [range.id, range]));
  const splices: Array<{ start: number; end: number; text: string }> = [];
  for (const change of revision.changes) {
    const range = ranges.get(change.elementId) ?? fail(`The element #${change.elementId} is not in the source.`);
    if (change.text !== undefined) {
      if (range.contentStart < 0 || range.hasChildElements) fail(`The element #${change.elementId} contains other elements; nothing was applied.`);
      splices.push({ start: range.contentStart, end: range.contentEnd, text: escapeMarkupText(change.text) });
    }
    if (change.style !== undefined && change.style.length > 0) {
      const opening = openingTag(source, range);
      const next = serializeStyle(mergedStyle(parseStyle(opening.styleValue), change.style));
      if (opening.styleValueStart !== undefined && opening.styleValueEnd !== undefined) {
        splices.push({ start: opening.styleValueStart, end: opening.styleValueEnd, text: next });
      } else {
        // Insert before the opening tag's closer (`>` or `/>`).
        const closer = opening.tag.endsWith("/>") ? opening.tag.length - 2 : opening.tag.length - 1;
        splices.push({ start: range.tagStart + closer, end: range.tagStart + closer, text: ` style="${next}"` });
      }
    }
  }
  const sorted = [...splices].sort((left, right) => left.start - right.start);
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.start < sorted[index - 1]!.end) fail("Two changes overlap in the source; nothing was applied.");
  }
  let next = source;
  for (const splice of [...splices].sort((left, right) => right.start - left.start)) {
    next = next.slice(0, splice.start) + splice.text + next.slice(splice.end);
  }
  // Verify by re-export: same ids in the same order, changed elements holding the revision's
  // values, every other element identical. Anything else means the apply is refused.
  const after = exportDesignDocument(revision.sourcePath, next);
  if (after.elements.map((element) => element.id).join("\u0000") !== before.elements.map((element) => element.id).join("\u0000")) {
    fail("Applying the revision would change the source's elements; nothing was applied.");
  }
  const changed = new Map(revision.changes.map((change) => [change.elementId, change]));
  for (const [index, element] of before.elements.entries()) {
    const now = after.elements[index]!;
    const change = changed.get(element.id);
    if (!change) {
      // A container's text is derived from its children, so it changes when a named child's
      // text does; only text-only elements and every style must stay identical.
      const textChanged = element.editableText && now.text !== element.text;
      if (textChanged || serializeStyle(now.style) !== serializeStyle(element.style)) {
        fail(`The element #${element.id} would change although the revision does not name it; nothing was applied.`);
      }
      continue;
    }
    if (change.text !== undefined && now.text !== change.text.replace(/\s+/gu, " ").trim()) {
      fail(`The element #${element.id} does not hold the revision's text after applying; nothing was applied.`);
    }
    if (change.style !== undefined && serializeStyle(now.style) !== serializeStyle(mergedStyle(element.style, change.style))) {
      fail(`The element #${element.id} does not hold the revision's style after applying; nothing was applied.`);
    }
  }
  return { source: next, sha256: after.sourceSha256, applied: revision.changes.map((change) => change.elementId) };
}

/** Parses a design document read from a file; refuses anything that is not one. */
export function parseDesignDocument(value: unknown): DesignDocument {
  const doc = value as Partial<DesignDocument> | null;
  if (!doc || typeof doc !== "object" || doc.format !== DESIGN_DOCUMENT_FORMAT) fail("That is not an Orvlet design document.");
  if (typeof doc.sourcePath !== "string" || !doc.sourcePath) fail("The design document does not name its source file.");
  if (typeof doc.sourceSha256 !== "string" || !/^[0-9a-f]{64}$/iu.test(doc.sourceSha256)) fail("The design document has no source SHA-256.");
  if (!Array.isArray(doc.elements)) fail("The design document has no element list.");
  const elements = doc.elements.map((raw, index): DesignElement => {
    const element = raw as Partial<DesignElement> | null;
    if (!element || typeof element.id !== "string" || !element.id) fail(`Design element ${index + 1} has no id.`);
    if (typeof element.text !== "string") fail(`The element #${element.id} has no text value.`);
    if (!Array.isArray(element.style)) fail(`The element #${element.id} has no style list.`);
    const style = element.style.map((entry) => {
      const item = entry as { property?: unknown; value?: unknown } | null;
      if (!item || typeof item.property !== "string" || typeof item.value !== "string") fail(`A style entry of #${element.id} is not { property, value }.`);
      return { property: item.property.trim().toLowerCase(), value: item.value.trim() };
    });
    return {
      id: element.id,
      tag: typeof element.tag === "string" ? element.tag : "",
      text: element.text,
      style,
      editableText: element.editableText === true,
      source: element.source ?? { tagStart: -1, contentStart: -1, contentEnd: -1 },
    };
  });
  return { format: DESIGN_DOCUMENT_FORMAT, sourcePath: doc.sourcePath, sourceSha256: doc.sourceSha256.toLowerCase(), elements };
}

/** Parses a design revision read from a file; refuses anything that is not one. */
export function parseDesignRevision(value: unknown): DesignRevision {
  const revision = value as Partial<DesignRevision> | null;
  if (!revision || typeof revision !== "object" || revision.format !== DESIGN_REVISION_FORMAT) fail("That is not an Orvlet design revision.");
  if (typeof revision.sourcePath !== "string" || !revision.sourcePath) fail("The design revision does not name its source file.");
  if (typeof revision.baseSha256 !== "string" || !/^[0-9a-f]{64}$/iu.test(revision.baseSha256)) fail("The design revision has no base SHA-256.");
  if (!Array.isArray(revision.changes) || revision.changes.length === 0) fail("The design revision has no changes.");
  return {
    format: DESIGN_REVISION_FORMAT,
    sourcePath: revision.sourcePath,
    baseSha256: revision.baseSha256.toLowerCase(),
    changes: revision.changes as DesignElementChange[],
  };
}

/**
 * The changes between the document exported from the current source and the same document after
 * the user edited it (text and inline style values only). Elements may not be added, removed,
 * renamed or reordered: element identity is the source `id`.
 */
export function diffDesignDocuments(base: DesignDocument, edited: DesignDocument): DesignElementChange[] {
  if (edited.sourceSha256 !== base.sourceSha256) {
    fail(
      `The source changed since this design document was exported: its SHA-256 is ${base.sourceSha256}, not ${edited.sourceSha256}. Export the design document again and redo the edits.`,
    );
  }
  const baseIds = base.elements.map((element) => element.id);
  const editedIds = edited.elements.map((element) => element.id);
  if (baseIds.join("\u0000") !== editedIds.join("\u0000")) {
    const missing = baseIds.filter((id) => !editedIds.includes(id));
    const added = editedIds.filter((id) => !baseIds.includes(id));
    fail(
      `Design elements cannot be added, removed or reordered in the design document${missing.length ? `; missing: ${missing.map((id) => `#${id}`).join(", ")}` : ""}${added.length ? `; unknown: ${added.map((id) => `#${id}`).join(", ")}` : ""}.`,
    );
  }
  const changes: DesignElementChange[] = [];
  for (const [index, before] of base.elements.entries()) {
    const after = edited.elements[index]!;
    const change: DesignElementChange = { elementId: before.id };
    if (after.text.replace(/\s+/gu, " ").trim() !== before.text) change.text = after.text;
    const style: Array<{ property: string; value: string | null }> = [];
    for (const entry of after.style) {
      const previous = before.style.find((candidate) => candidate.property === entry.property);
      if (previous?.value !== entry.value) style.push({ property: entry.property, value: entry.value });
    }
    for (const entry of before.style) {
      if (!after.style.some((candidate) => candidate.property === entry.property)) style.push({ property: entry.property, value: null });
    }
    if (style.length > 0) change.style = style;
    if (change.text !== undefined || change.style !== undefined) changes.push(change);
  }
  return changes;
}

export interface DesignRevisionReviewLine {
  elementId: string;
  kind: "text" | "style";
  property?: string;
  before: string | null;
  after: string | null;
}

/** One line per changed value, against the document the revision was made from. */
export function reviewDesignRevision(document: DesignDocument, revision: DesignRevision): DesignRevisionReviewLine[] {
  const byId = new Map(document.elements.map((element) => [element.id, element]));
  const lines: DesignRevisionReviewLine[] = [];
  for (const change of revision.changes) {
    const element = byId.get(change.elementId) ?? fail(`The design document has no element #${change.elementId}.`);
    if (change.text !== undefined) lines.push({ elementId: element.id, kind: "text", before: element.text, after: change.text });
    for (const entry of change.style ?? []) {
      const previous = element.style.find((candidate) => candidate.property === entry.property);
      lines.push({ elementId: element.id, kind: "style", property: entry.property, before: previous?.value ?? null, after: entry.value });
    }
  }
  return lines;
}

/** Line-level preview of what applying would change in the source: `-`/`+` pairs per changed line. */
export function previewSourceChange(before: string, after: string): string[] {
  const left = before.split("\n");
  const right = after.split("\n");
  const out: string[] = [];
  if (left.length !== right.length) {
    // Text edits never add or remove lines in practice; fall back to the full changed span.
    let start = 0;
    while (start < left.length && start < right.length && left[start] === right[start]) start += 1;
    let endLeft = left.length - 1;
    let endRight = right.length - 1;
    while (endLeft >= start && endRight >= start && left[endLeft] === right[endRight]) {
      endLeft -= 1;
      endRight -= 1;
    }
    out.push(`@@ line ${start + 1}`);
    for (const line of left.slice(start, endLeft + 1)) out.push(`- ${line}`);
    for (const line of right.slice(start, endRight + 1)) out.push(`+ ${line}`);
    return out;
  }
  for (const [index, line] of left.entries()) {
    if (line === right[index]) continue;
    out.push(`@@ line ${index + 1}`, `- ${line}`, `+ ${right[index]}`);
  }
  return out;
}
