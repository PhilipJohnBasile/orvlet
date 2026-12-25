// Element edits (specs/element-feedback.md, "Applying edits"): apply requested changes to named
// elements of one file — a text range of Markdown/text or Word, an Excel cell, a PowerPoint shape's
// text, an HTML/SVG element's text by id, or a fill of a PNG region — and prove that nothing else
// changed: the file's other elements (and, for Office files, its other ZIP parts byte for byte, for
// text its characters outside the edited ranges, for images its pixels outside the region) are
// identical before and after. Refused before anything is written when the file's SHA-256 is not the
// expected one, when an element cannot be found without guessing, or when the proof fails. Pure
// apart from zlib/crypto; the caller reads and writes the file. Node only.
import type { ElementDocumentKind, ElementSnapshot } from "./element-feedback.js";
import { escapeMarkupText, extractMarkupElementRanges } from "./element-feedback-markup.js";
import { ELEMENT_EDIT_MAX_EDITS, elementEditSchema, type ElementEdit } from "./element-edit-schema.js";
import { resolveElementAnchor } from "./element-feedback-resolve.js";
import { cellEditAnchorProblem } from "./element-feedback-resolve-cell.js";
import { ElementEditError, changedZipParts, editDocxText, editPptxObjects, editXlsxCells, rewriteZip } from "./element-edit-office.js";
import { PngEditError, decodePng, encodePng, fillRegion, parseFillColor, regionPixels, channelsOf } from "./element-edit-png.js";
import { buildElementSnapshot, sha256Hex, ElementSnapshotError } from "./element-snapshot.js";
import { OfficeArchive, OfficeDocumentError } from "./office-text.js";

export { ElementEditError, ELEMENT_EDIT_MAX_EDITS, elementEditSchema, type ElementEdit };

const EDIT_TYPE_FOR_KIND: Partial<Record<ElementDocumentKind, ElementEdit["type"]>> = {
  text: "text",
  docx: "text",
  xlsx: "cell",
  pptx: "slideObject",
  markup: "markupElement",
  image: "imageRegion",
};

export interface ElementEditChange {
  /** Short label of the edited element (`Budget!C3`, `#headline <h1>`, …). */
  label: string;
  /** Its content before the edit (for a correction or undo by a second edit). */
  before: string;
  after: string;
}

export interface ElementEditProof {
  /** Elements of the file that were compared and are identical before and after. */
  unchangedElements: number;
  /** Office: ZIP parts copied byte for byte, and the parts that were rewritten. */
  unchangedParts?: number;
  editedParts?: string[];
  /** Text and markup: characters outside the edited ranges, all identical. */
  unchangedCharacters?: number;
  /** Images: pixels outside the region, all identical. */
  unchangedPixels?: number;
}

export interface ElementEditResult {
  kind: ElementDocumentKind;
  bytes: Uint8Array;
  previousSha256: string;
  sha256: string;
  changes: ElementEditChange[];
  proof: ElementEditProof;
}

function fail(message: string): never {
  throw new ElementEditError(message);
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

type TextLikeEdit = Extract<ElementEdit, { type: "text" }>;

/** The current offset of a text edit's quote: exact at `start`, or located through the anchor context. */
function locateText(snapshot: ElementSnapshot, edit: TextLikeEdit): number {
  const text = snapshot.text ?? "";
  if (edit.prefix !== undefined || edit.suffix !== undefined) {
    const resolution = resolveElementAnchor(
      {
        path: snapshot.path,
        documentKind: snapshot.kind,
        documentSha256: snapshot.sha256,
        target: {
          type: "text",
          quote: edit.quote,
          prefix: edit.prefix ?? "",
          suffix: edit.suffix ?? "",
          start: edit.start,
          ...(edit.occurrences !== undefined ? { occurrences: edit.occurrences } : {}),
        },
      },
      snapshot,
    );
    if ((resolution.state === "current" || resolution.state === "moved") && resolution.location?.type === "text") return resolution.location.start;
    fail(`The quoted text cannot be located without guessing (${resolution.detail}) Re-read the file and ask for a re-anchored comment.`);
  }
  if (text.slice(edit.start, edit.start + edit.quote.length) !== edit.quote) {
    fail(`The quoted text is not at character ${edit.start + 1}; the file changed. Re-read it and use the current position.`);
  }
  return edit.start;
}

function spliceAll(text: string, ranges: ReadonlyArray<{ start: number; end: number; text: string }>): string {
  let next = text;
  for (const range of [...ranges].sort((left, right) => right.start - left.start)) next = next.slice(0, range.start) + range.text + next.slice(range.end);
  return next;
}

function assertNoOverlap(ranges: ReadonlyArray<{ start: number; end: number }>): void {
  const sorted = [...ranges].sort((left, right) => left.start - right.start);
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.start < sorted[index - 1]!.end) fail("Two edits overlap; combine them into one.");
  }
}

function textRanges(snapshot: ElementSnapshot, edits: readonly TextLikeEdit[]) {
  const ranges = edits.map((edit) => {
    const start = locateText(snapshot, edit);
    return { start, end: start + edit.quote.length, text: edit.new_text, quote: edit.quote };
  });
  assertNoOverlap(ranges);
  return ranges;
}

function unchangedOutside(before: string, after: string, ranges: ReadonlyArray<{ start: number; end: number; text: string }>): number {
  // Map each untouched segment of `before` to its place in `after` and compare it.
  let shift = 0;
  let previous = 0;
  let unchanged = 0;
  for (const range of [...ranges].sort((left, right) => left.start - right.start)) {
    const segment = before.slice(previous, range.start);
    if (after.slice(previous + shift, range.start + shift) !== segment) fail("The edit changed text outside the named elements; nothing was written.");
    unchanged += segment.length;
    shift += range.text.length - (range.end - range.start);
    previous = range.end;
  }
  const tail = before.slice(previous);
  if (after.slice(previous + shift) !== tail) fail("The edit changed text outside the named elements; nothing was written.");
  return unchanged + tail.length;
}

function applyText(path: string, bytes: Uint8Array, snapshot: ElementSnapshot, edits: readonly TextLikeEdit[]) {
  const before = utf8(bytes);
  const ranges = textRanges(snapshot, edits);
  const after = spliceAll(before, ranges);
  const out = new TextEncoder().encode(after);
  const unchangedCharacters = unchangedOutside(before, after, ranges);
  return {
    bytes: out,
    changes: ranges.map((range) => ({ label: `Text at character ${range.start + 1}`, before: range.quote, after: range.text })),
    proof: { unchangedElements: 0, unchangedCharacters },
    check: (next: ElementSnapshot) => next.text === after || fail("The written text does not match the edit; nothing was written."),
    path,
  };
}

function applyDocx(bytes: Uint8Array, snapshot: ElementSnapshot, edits: readonly TextLikeEdit[]) {
  const ranges = textRanges(snapshot, edits);
  const parts = editDocxText(new OfficeArchive(bytes), snapshot.text ?? "", ranges.map((range) => ({ quote: range.quote, start: range.start, newText: range.text })));
  const expected = spliceAll(snapshot.text ?? "", ranges);
  return {
    bytes: rewriteZip(bytes, parts),
    changes: ranges.map((range) => ({ label: `Text at character ${range.start + 1}`, before: range.quote, after: range.text })),
    check: (next: ElementSnapshot) => {
      if (next.text !== expected) fail("The Word document's text after the edit is not exactly the requested change; nothing was written.");
      return { unchangedElements: 0, unchangedCharacters: unchangedOutside(snapshot.text ?? "", next.text, ranges) };
    },
  };
}

function applyCells(bytes: Uint8Array, snapshot: ElementSnapshot, edits: ReadonlyArray<Extract<ElementEdit, { type: "cell" }>>) {
  const keys = new Set<string>();
  for (const edit of edits) {
    const sheet = snapshot.sheets?.find((entry) => entry.name === edit.sheet) ?? fail(`The sheet "${edit.sheet}" is not in the workbook.`);
    const current = sheet.cells[edit.cell] ?? "";
    if (edit.value !== undefined && current !== edit.value) {
      fail(`The cell ${edit.sheet}!${edit.cell} now holds "${current}", not "${edit.value}"; the workbook changed. Re-read it.`);
    }
    const anchorProblem = cellEditAnchorProblem(snapshot, edit);
    if (anchorProblem) fail(anchorProblem);
    const key = `${edit.sheet}!${edit.cell}`;
    if (keys.has(key)) fail(`The cell ${key} is edited twice; combine the edits.`);
    keys.add(key);
  }
  const parts = editXlsxCells(new OfficeArchive(bytes), edits.map((edit) => ({ sheet: edit.sheet, cell: edit.cell, newValue: edit.new_value })));
  return {
    bytes: rewriteZip(bytes, parts),
    changes: edits.map((edit) => ({
      label: `${edit.sheet}!${edit.cell}`,
      before: snapshot.sheets?.find((entry) => entry.name === edit.sheet)?.cells[edit.cell] ?? "",
      after: edit.new_value,
    })),
    check: (next: ElementSnapshot) => {
      let unchangedElements = 0;
      const beforeSheets = snapshot.sheets ?? [];
      const afterSheets = next.sheets ?? [];
      if (beforeSheets.map((sheet) => sheet.name).join("\u0000") !== afterSheets.map((sheet) => sheet.name).join("\u0000")) fail("The sheets changed; nothing was written.");
      for (const [index, sheet] of beforeSheets.entries()) {
        const after = afterSheets[index]!.cells;
        for (const reference of new Set([...Object.keys(sheet.cells), ...Object.keys(after)])) {
          const key = `${sheet.name}!${reference}`;
          if (keys.has(key)) {
            const edit = edits.find((entry) => `${entry.sheet}!${entry.cell}` === key)!;
            if (after[reference] !== edit.new_value) fail(`The cell ${key} does not hold the new value after the edit; nothing was written.`);
          } else if (sheet.cells[reference] !== after[reference]) {
            fail(`The cell ${key} would change although it was not named; nothing was written.`);
          } else {
            unchangedElements += 1;
          }
        }
      }
      return { unchangedElements };
    },
  };
}

const normalizeShapeText = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");

function applySlides(bytes: Uint8Array, snapshot: ElementSnapshot, edits: ReadonlyArray<Extract<ElementEdit, { type: "slideObject" }>>) {
  const keys = new Set<string>();
  const labels = new Map<string, string>();
  for (const edit of edits) {
    const slide = snapshot.slides?.find((entry) => entry.slideId === edit.slide_id) ?? fail(`The slide with id ${edit.slide_id} is not in the presentation.`);
    const object = slide.objects.find((entry) => entry.id === edit.object_id) ?? fail(`The object with id ${edit.object_id} is not on slide ${slide.index + 1}.`);
    if (edit.text !== undefined && object.text !== edit.text) fail(`"${object.name}" no longer has the expected text; the presentation changed. Re-read it.`);
    const key = `${edit.slide_id}:${edit.object_id}`;
    if (keys.has(key)) fail("The same object is edited twice; combine the edits.");
    keys.add(key);
    labels.set(key, `Slide ${slide.index + 1} · ${object.name || object.id}`);
  }
  const parts = editPptxObjects(new OfficeArchive(bytes), edits.map((edit) => ({ slideId: edit.slide_id, objectId: edit.object_id, newText: edit.new_text })));
  return {
    bytes: rewriteZip(bytes, parts),
    changes: edits.map((edit) => ({
      label: labels.get(`${edit.slide_id}:${edit.object_id}`)!,
      before: snapshot.slides?.find((slide) => slide.slideId === edit.slide_id)?.objects.find((object) => object.id === edit.object_id)?.text ?? "",
      after: normalizeShapeText(edit.new_text),
    })),
    check: (next: ElementSnapshot) => {
      let unchangedElements = 0;
      const beforeSlides = snapshot.slides ?? [];
      const afterSlides = next.slides ?? [];
      if (beforeSlides.map((slide) => slide.slideId).join(",") !== afterSlides.map((slide) => slide.slideId).join(",")) fail("The slides changed; nothing was written.");
      for (const [index, slide] of beforeSlides.entries()) {
        const after = afterSlides[index]!.objects;
        if (slide.objects.map((object) => object.id).join(",") !== after.map((object) => object.id).join(",")) fail("The objects of a slide changed; nothing was written.");
        for (const [position, object] of slide.objects.entries()) {
          const now = after[position]!;
          const key = `${slide.slideId}:${object.id}`;
          if (keys.has(key)) {
            const edit = edits.find((entry) => `${entry.slide_id}:${entry.object_id}` === key)!;
            if (now.text !== normalizeShapeText(edit.new_text)) fail(`"${object.name}" does not hold the new text after the edit; nothing was written.`);
          } else if (now.text !== object.text || now.name !== object.name || now.type !== object.type) {
            fail(`"${object.name}" would change although it was not named; nothing was written.`);
          } else {
            unchangedElements += 1;
          }
        }
      }
      return { unchangedElements };
    },
  };
}

function applyMarkup(bytes: Uint8Array, edits: ReadonlyArray<Extract<ElementEdit, { type: "markupElement" }>>) {
  const before = utf8(bytes);
  const elements = extractMarkupElementRanges(before);
  const ranges = edits.map((edit) => {
    const matches = elements.filter((element) => element.id === edit.element_id);
    if (matches.length === 0) fail(`The element #${edit.element_id} is not in the file.`);
    if (matches.length > 1) fail(`More than one element has the id "${edit.element_id}"; nothing was written.`);
    const element = matches[0]!;
    if (edit.text !== undefined && element.text !== edit.text) fail(`The element #${edit.element_id} no longer has the expected text; the file changed. Re-read it.`);
    if (element.contentStart < 0 || element.hasChildElements) fail(`The element #${edit.element_id} contains other elements; edit an element that holds only text.`);
    return { start: element.contentStart, end: element.contentEnd, text: escapeMarkupText(edit.new_text), element, newText: edit.new_text };
  });
  assertNoOverlap(ranges);
  const after = spliceAll(before, ranges);
  const unchangedCharacters = unchangedOutside(before, after, ranges);
  const edited = new Set(ranges.map((range) => range.element.id));
  const containsEdited = (element: (typeof elements)[number]) =>
    ranges.some((range) => element.contentStart >= 0 && element.contentStart <= range.start && element.contentEnd >= range.end);
  return {
    bytes: new TextEncoder().encode(after),
    changes: ranges.map((range) => ({ label: `#${range.element.id} <${range.element.tag}>`, before: range.element.text, after: range.newText })),
    check: () => {
      const now = extractMarkupElementRanges(after);
      if (now.map((element) => element.id).join("\u0000") !== elements.map((element) => element.id).join("\u0000")) fail("The elements of the file changed; nothing was written.");
      let unchangedElements = 0;
      for (const [index, element] of elements.entries()) {
        const next = now[index]!;
        if (edited.has(element.id)) {
          const range = ranges.find((entry) => entry.element.id === element.id)!;
          if (next.text !== range.newText.replace(/\s+/gu, " ").trim()) fail(`The element #${element.id} does not hold the new text after the edit; nothing was written.`);
        } else if (containsEdited(element)) {
          // An element around an edited one: its text includes the edit; its own markup is unchanged (checked above).
        } else if (next.text !== element.text || next.tag !== element.tag) {
          fail(`The element #${element.id} would change although it was not named; nothing was written.`);
        } else {
          unchangedElements += 1;
        }
      }
      return { unchangedElements, unchangedCharacters };
    },
  };
}

function applyRegions(bytes: Uint8Array, edits: ReadonlyArray<Extract<ElementEdit, { type: "imageRegion" }>>) {
  let image;
  try {
    image = decodePng(bytes);
  } catch (error) {
    fail(error instanceof PngEditError ? error.message : "The image could not be decoded.");
  }
  const original = Uint8Array.from(image.pixels);
  const rects = edits.map((edit) => ({ rect: regionPixels(image.width, image.height, edit), color: parseFillColor(edit.fill), edit }));
  for (const { rect, color } of rects) fillRegion(image, rect, color);
  const out = encodePng(image);
  const channels = channelsOf(image.colorType);
  const inside = (x: number, y: number) => rects.some(({ rect }) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom);
  return {
    bytes: out,
    changes: rects.map(({ rect, edit }) => ({
      label: `Region ${rect.left},${rect.top} ${rect.right - rect.left}×${rect.bottom - rect.top} px`,
      before: "",
      after: `filled with ${edit.fill}`,
    })),
    check: () => {
      const decoded = decodePng(out);
      let unchangedPixels = 0;
      for (let y = 0; y < image.height; y += 1) {
        for (let x = 0; x < image.width; x += 1) {
          if (inside(x, y)) continue;
          const at = (y * image.width + x) * channels;
          for (let channel = 0; channel < channels; channel += 1) {
            if (decoded.pixels[at + channel] !== original[at + channel]) fail("A pixel outside the region would change; nothing was written.");
          }
          unchangedPixels += 1;
        }
      }
      return { unchangedElements: 0, unchangedPixels };
    },
  };
}

/**
 * Applies `edits` to the file `bytes` of `path` (kind from its extension). Throws ElementEditError
 * (a user-facing sentence) when the hash is not `expectedSha256`, an element cannot be found, or
 * anything other than the named elements would change.
 */
export function applyElementEdits(
  path: string,
  kind: ElementDocumentKind,
  bytes: Uint8Array,
  expectedSha256: string,
  rawEdits: readonly ElementEdit[],
): ElementEditResult {
  const previousSha256 = sha256Hex(bytes);
  if (previousSha256 !== expectedSha256.toLowerCase()) {
    fail(
      `The file changed since it was reviewed: its SHA-256 is ${previousSha256}, not ${expectedSha256}. Nothing was written. Re-read the file and check that each element still resolves before editing.`,
    );
  }
  const edits = rawEdits.map((edit) => elementEditSchema.parse(edit));
  if (edits.length === 0 || edits.length > ELEMENT_EDIT_MAX_EDITS) fail(`Give between 1 and ${ELEMENT_EDIT_MAX_EDITS} edits.`);
  const expectedType = EDIT_TYPE_FOR_KIND[kind] ?? fail("Element edits support Markdown, text, Word, Excel, PowerPoint, HTML, SVG and PNG files.");
  const wrong = edits.find((edit) => edit.type !== expectedType);
  if (wrong) fail(`A ${kind} file takes "${expectedType}" edits, not "${wrong.type}".`);
  try {
    const before = kind === "image" ? null : buildElementSnapshot(path, kind, bytes);
    let out: Uint8Array;
    let changes: ElementEditChange[];
    let proof: ElementEditProof;
    switch (kind) {
      case "text": {
        const applied = applyText(path, bytes, before!, edits as TextLikeEdit[]);
        applied.check(buildElementSnapshot(path, kind, applied.bytes));
        ({ bytes: out, changes, proof } = applied);
        break;
      }
      case "docx": {
        const applied = applyDocx(bytes, before!, edits as TextLikeEdit[]);
        out = applied.bytes;
        changes = applied.changes;
        proof = applied.check(buildElementSnapshot(path, kind, out));
        break;
      }
      case "xlsx": {
        const applied = applyCells(bytes, before!, edits as Array<Extract<ElementEdit, { type: "cell" }>>);
        out = applied.bytes;
        changes = applied.changes;
        proof = applied.check(buildElementSnapshot(path, kind, out));
        break;
      }
      case "pptx": {
        const applied = applySlides(bytes, before!, edits as Array<Extract<ElementEdit, { type: "slideObject" }>>);
        out = applied.bytes;
        changes = applied.changes;
        proof = applied.check(buildElementSnapshot(path, kind, out));
        break;
      }
      case "markup": {
        const applied = applyMarkup(bytes, edits as Array<Extract<ElementEdit, { type: "markupElement" }>>);
        out = applied.bytes;
        changes = applied.changes;
        proof = applied.check();
        break;
      }
      case "image": {
        const applied = applyRegions(bytes, edits as Array<Extract<ElementEdit, { type: "imageRegion" }>>);
        out = applied.bytes;
        changes = applied.changes;
        proof = applied.check();
        break;
      }
      default:
        fail("Element edits support Markdown, text, Word, Excel, PowerPoint, HTML, SVG and PNG files.");
    }
    if (kind === "docx" || kind === "xlsx" || kind === "pptx") {
      const parts = changedZipParts(bytes, out);
      proof = { ...proof, unchangedParts: parts.unchanged, editedParts: parts.changed };
    }
    return { kind, bytes: out, previousSha256, sha256: sha256Hex(out), changes, proof };
  } catch (error) {
    if (error instanceof ElementEditError) throw error;
    if (error instanceof OfficeDocumentError || error instanceof ElementSnapshotError || error instanceof PngEditError) throw new ElementEditError(error.message);
    throw error;
  }
}
