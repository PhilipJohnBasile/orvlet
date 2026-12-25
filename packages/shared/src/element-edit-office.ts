// Office element edits (specs/element-feedback.md, "Applying edits"): replace the text of a Word
// text range, the value of an Excel cell or the text of a PowerPoint shape inside the one XML part
// that holds it, and rewrite the ZIP package so every other part is copied byte for byte. Node only.
import { deflateRawSync } from "node:zlib";
import { crc32 } from "./element-edit-png.js";
import { OfficeArchive, OfficeDocumentError, attribute, decodeXmlText, readUint16, readUint32 } from "./office-archive.js";
import { readRelationships } from "./office-text.js";

export class ElementEditError extends Error {}

// ---------------------------------------------------------------------------------------------
// ZIP rewrite
// ---------------------------------------------------------------------------------------------

interface RawEntry {
  name: string;
  central: Uint8Array;
  localStart: number;
  localEnd: number;
}

function rawEntries(bytes: Uint8Array): RawEntry[] {
  let end = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 0xffff - 22); offset -= 1) {
    if (readUint32(bytes, offset) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  if (end < 0) throw new ElementEditError("The file is not a valid Office document (no ZIP directory).");
  const count = readUint16(bytes, end + 10);
  let offset = readUint32(bytes, end + 16);
  const decoder = new TextDecoder();
  const entries: RawEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (readUint32(bytes, offset) !== 0x02014b50) throw new ElementEditError("The document's ZIP directory is damaged.");
    const flags = readUint16(bytes, offset + 8);
    const compressedSize = readUint32(bytes, offset + 20);
    const nameLength = readUint16(bytes, offset + 28);
    const centralLength = 46 + nameLength + readUint16(bytes, offset + 30) + readUint16(bytes, offset + 32);
    const localStart = readUint32(bytes, offset + 42);
    if (readUint32(bytes, localStart) !== 0x04034b50) throw new ElementEditError("The document's ZIP entries are damaged.");
    let localEnd = localStart + 30 + readUint16(bytes, localStart + 26) + readUint16(bytes, localStart + 28) + compressedSize;
    if (flags & 0x08) localEnd += readUint32(bytes, localEnd) === 0x08074b50 ? 16 : 12;
    entries.push({
      name: decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength)),
      central: bytes.subarray(offset, offset + centralLength),
      localStart,
      localEnd,
    });
    offset += centralLength;
  }
  return entries;
}

export interface ZipRewriteChanges {
  /** New parts, appended after the existing entries in insertion order. */
  additions?: ReadonlyMap<string, string | Uint8Array>;
  /** Existing parts to leave out of the package. */
  removals?: ReadonlySet<string>;
}

/**
 * The package with the named parts replaced (and, optionally, parts added or removed); every other
 * entry is copied unchanged, byte for byte and in order.
 */
export function rewriteZip(
  bytes: Uint8Array,
  replacements: ReadonlyMap<string, string | Uint8Array>,
  changes: ZipRewriteChanges = {},
): Buffer {
  const entries = rawEntries(bytes);
  const existing = new Set(entries.map((entry) => entry.name));
  for (const name of [...replacements.keys(), ...(changes.removals ?? [])]) {
    if (!existing.has(name)) throw new ElementEditError(`The part ${name} is not in the document.`);
  }
  for (const name of changes.additions?.keys() ?? []) {
    if (existing.has(name)) throw new ElementEditError(`The part ${name} is already in the document.`);
  }
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  const written: Array<{ name: string; replacement: string | Uint8Array | undefined; entry?: RawEntry }> = [
    ...entries.filter((entry) => !changes.removals?.has(entry.name)).map((entry) => ({ name: entry.name, replacement: replacements.get(entry.name), entry })),
    ...[...(changes.additions ?? new Map<string, string | Uint8Array>())].map(([name, replacement]) => ({ name, replacement })),
  ];
  for (const { name: entryName, replacement, entry } of written) {
    if (replacement === undefined && entry) {
      const local = Buffer.from(bytes.subarray(entry.localStart, entry.localEnd));
      const central = Buffer.from(entry.central);
      central.writeUInt32LE(offset, 42);
      locals.push(local);
      centrals.push(central);
      offset += local.length;
      continue;
    }
    const name = Buffer.from(entryName, "utf8");
    const raw = typeof replacement === "string" ? Buffer.from(replacement, "utf8") : Buffer.from(replacement ?? new Uint8Array());
    const body = deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(((2000 - 1980) << 9) | (1 << 5) | 1, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(((2000 - 1980) << 9) | (1 << 5) | 1, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(written.length, 8);
  end.writeUInt16LE(written.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** The names of the parts whose stored bytes differ between two packages (or exist in one only). */
export function changedZipParts(before: Uint8Array, after: Uint8Array): { changed: string[]; unchanged: number } {
  const map = (bytes: Uint8Array) => {
    const entries = rawEntries(bytes);
    return new Map(entries.map((entry) => {
      // Compare the stored data from the end of the local header name/extra on.
      const header = 30 + readUint16(bytes, entry.localStart + 26) + readUint16(bytes, entry.localStart + 28);
      return [entry.name, Buffer.from(bytes.subarray(entry.localStart + header, entry.localEnd))] as const;
    }));
  };
  const left = map(before);
  const right = map(after);
  const changed: string[] = [];
  let unchanged = 0;
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(name);
    const b = right.get(name);
    if (a && b && a.equals(b)) unchanged += 1;
    else changed.push(name);
  }
  return { changed, unchanged };
}

// ---------------------------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------------------------

export function escapeXmlText(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

interface Tag {
  start: number;
  end: number;
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attributes: string;
}

function* tags(xml: string): Generator<Tag> {
  const pattern = /<(\/?)([A-Za-z_][\w.:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gu;
  for (let match = pattern.exec(xml); match; match = pattern.exec(xml)) {
    const attributes = match[3] ?? "";
    yield {
      start: match.index,
      end: pattern.lastIndex,
      name: match[2]!,
      closing: match[1] === "/",
      selfClosing: attributes.trimEnd().endsWith("/"),
      attributes,
    };
  }
}

/** The `[start, end)` range of the element whose opening tag starts at `open` (balanced by name). */
function elementEnd(xml: string, open: Tag): number {
  if (open.selfClosing) return open.end;
  let depth = 0;
  for (const tag of tags(xml.slice(open.start))) {
    if (tag.name !== open.name) continue;
    if (!tag.closing && !tag.selfClosing) depth += 1;
    else if (tag.closing) {
      depth -= 1;
      if (depth === 0) return open.start + tag.end;
    }
  }
  throw new ElementEditError(`The <${open.name}> element is not closed.`);
}

// ---------------------------------------------------------------------------------------------
// Word: a text range inside one paragraph
// ---------------------------------------------------------------------------------------------

interface WordPiece {
  /** Raw text range in the XML (between <w:t ...> and </w:t>), or the tag itself for tab/break. */
  start: number;
  end: number;
  text: string;
  editable: boolean;
  tagStart: number;
  tagEnd: number;
}

function wordParagraphs(xml: string): WordPiece[][] {
  const paragraphs: WordPiece[][] = [];
  let current: WordPiece[] | null = null;
  let deleted = 0;
  let textOpen: Tag | null = null;
  for (const tag of tags(xml)) {
    if (tag.name === "w:del" || tag.name === "w:moveFrom") {
      if (tag.closing) deleted = Math.max(0, deleted - 1);
      else if (!tag.selfClosing) deleted += 1;
    } else if (tag.name === "w:p") {
      if (!tag.closing) {
        if (current) paragraphs.push(current);
        current = [];
        if (tag.selfClosing) {
          paragraphs.push(current);
          current = null;
        }
      } else if (current) {
        paragraphs.push(current);
        current = null;
      }
    } else if (tag.name === "w:t") {
      if (!tag.closing && !tag.selfClosing) textOpen = tag;
      else if (tag.closing && textOpen && current && deleted === 0) {
        current.push({ start: textOpen.end, end: tag.start, text: decodeXmlText(xml.slice(textOpen.end, tag.start)), editable: true, tagStart: textOpen.start, tagEnd: textOpen.end });
        textOpen = null;
      } else if (tag.closing) textOpen = null;
    } else if ((tag.name === "w:tab" || tag.name === "w:br" || tag.name === "w:cr") && current && deleted === 0 && !tag.closing) {
      current.push({ start: tag.start, end: tag.end, text: tag.name === "w:tab" ? "\t" : " ", editable: false, tagStart: tag.start, tagEnd: tag.end });
    }
  }
  if (current) paragraphs.push(current);
  return paragraphs;
}

function countOccurrences(text: string, quote: string): number[] {
  const found: number[] = [];
  for (let index = text.indexOf(quote); index >= 0; index = text.indexOf(quote, index + 1)) found.push(index);
  return found;
}

export interface WordTextEdit {
  quote: string;
  /** Offset of the quote in the extracted document text (specs/document-reading.md). */
  start: number;
  newText: string;
}

/** Replaces each quote (located by its offset in the extracted text) inside its paragraph. */
export function editDocxText(archive: OfficeArchive, extractedText: string, edits: readonly WordTextEdit[]): Map<string, string> {
  const part = "word/document.xml";
  const xml = archive.read(part);
  if (xml === null) throw new OfficeDocumentError("The document has no word/document.xml part.");
  const paragraphs = wordParagraphs(xml);
  const changes: Array<{ start: number; end: number; text: string }> = [];
  const tagFixes = new Map<number, { start: number; end: number; text: string }>();
  for (const edit of edits) {
    if (edit.quote.includes("\n") || edit.newText.includes("\n")) {
      throw new ElementEditError("A Word text edit must stay inside one paragraph (no line breaks).");
    }
    const inText = countOccurrences(extractedText, edit.quote);
    const index = inText.indexOf(edit.start);
    if (index < 0) throw new ElementEditError(`The quote is not at character ${edit.start + 1} of the document text.`);
    const hits: Array<{ paragraph: WordPiece[]; at: number }> = [];
    for (const paragraph of paragraphs) {
      const text = paragraph.map((piece) => piece.text).join("");
      for (const at of countOccurrences(text, edit.quote)) hits.push({ paragraph, at });
    }
    if (hits.length !== inText.length) {
      throw new ElementEditError("The quote cannot be matched to the document's paragraphs exactly; edit a quote without heading, list or table markup.");
    }
    const { paragraph, at } = hits[index]!;
    let offset = 0;
    let remaining = edit.newText;
    const quoteEnd = at + edit.quote.length;
    for (const piece of paragraph) {
      const pieceStart = offset;
      const pieceEnd = offset + piece.text.length;
      offset = pieceEnd;
      if (pieceEnd <= at || pieceStart >= quoteEnd) continue;
      if (!piece.editable) throw new ElementEditError("The quote spans a tab or line break; choose text without it.");
      const from = Math.max(at, pieceStart) - pieceStart;
      const to = Math.min(quoteEnd, pieceEnd) - pieceStart;
      const replaced = piece.text.slice(0, from) + remaining + piece.text.slice(to);
      remaining = "";
      changes.push({ start: piece.start, end: piece.end, text: escapeXmlText(replaced) });
      if (/^\s|\s$/u.test(replaced)) {
        const open = xml.slice(piece.tagStart, piece.tagEnd);
        if (!/xml:space\s*=/u.test(open)) tagFixes.set(piece.tagStart, { start: piece.tagStart, end: piece.tagEnd, text: open.replace(/^<w:t/u, '<w:t xml:space="preserve"') });
      }
    }
  }
  const all = [...changes, ...tagFixes.values()].sort((left, right) => right.start - left.start);
  for (let index = 1; index < all.length; index += 1) {
    if (all[index]!.end > all[index - 1]!.start) throw new ElementEditError("Two edits overlap; combine them into one.");
  }
  let next = xml;
  for (const change of all) next = next.slice(0, change.start) + change.text + next.slice(change.end);
  return new Map([[part, next]]);
}

// ---------------------------------------------------------------------------------------------
// Excel: one cell's value
// ---------------------------------------------------------------------------------------------

function workbookSheetPath(archive: OfficeArchive, sheetName: string): string {
  const workbook = archive.read("xl/workbook.xml");
  if (workbook === null) throw new OfficeDocumentError("The workbook has no xl/workbook.xml part.");
  const relationships = readRelationships(archive, "xl/_rels/workbook.xml.rels", "xl");
  for (const tag of tags(workbook)) {
    if (tag.name !== "sheet" || tag.closing) continue;
    if (decodeXmlText(attribute(tag.attributes, "name") ?? "") !== sheetName) continue;
    const id = attribute(tag.attributes, "r:id");
    const path = id ? relationships.get(id) : undefined;
    if (path) return path;
  }
  throw new ElementEditError(`The sheet "${sheetName}" is not in the workbook.`);
}

export interface CellEdit {
  sheet: string;
  cell: string;
  newValue: string;
}

export function editXlsxCells(archive: OfficeArchive, edits: readonly CellEdit[]): Map<string, string> {
  const parts = new Map<string, string>();
  for (const edit of edits) {
    const path = workbookSheetPath(archive, edit.sheet);
    const xml = parts.get(path) ?? archive.read(path);
    if (xml === null) throw new ElementEditError(`The sheet "${edit.sheet}" has no data part.`);
    if (!edit.newValue) throw new ElementEditError("A cell edit needs a new value; clear cells in Excel instead.");
    let open: Tag | undefined;
    for (const tag of tags(xml)) {
      if (tag.name === "c" && !tag.closing && (attribute(tag.attributes, "r") ?? "").toUpperCase() === edit.cell) {
        open = tag;
        break;
      }
    }
    if (!open) throw new ElementEditError(`The cell ${edit.sheet}!${edit.cell} has no stored value to replace.`);
    const end = elementEnd(xml, open);
    const element = xml.slice(open.start, end);
    if (/<f[\s>/]/u.test(element)) throw new ElementEditError(`The cell ${edit.sheet}!${edit.cell} holds a formula; edit formulas in Excel.`);
    const style = attribute(open.attributes, "s");
    const keep = `r="${edit.cell}"${style !== undefined ? ` s="${style}"` : ""}`;
    const numeric = /^-?(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,15})?$/u.test(edit.newValue);
    const replacement = numeric
      ? `<c ${keep}><v>${edit.newValue}</v></c>`
      : `<c ${keep} t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(edit.newValue)}</t></is></c>`;
    parts.set(path, xml.slice(0, open.start) + replacement + xml.slice(end));
  }
  return parts;
}

// ---------------------------------------------------------------------------------------------
// PowerPoint: one shape's text
// ---------------------------------------------------------------------------------------------

function slidePath(archive: OfficeArchive, slideId: string): string {
  const presentation = archive.read("ppt/presentation.xml");
  if (presentation === null) throw new OfficeDocumentError("The presentation has no ppt/presentation.xml part.");
  const relationships = readRelationships(archive, "ppt/_rels/presentation.xml.rels", "ppt");
  for (const tag of tags(presentation)) {
    if (tag.name !== "p:sldId" || tag.closing || attribute(tag.attributes, "id") !== slideId) continue;
    const id = attribute(tag.attributes, "r:id");
    const path = id ? relationships.get(id) : undefined;
    if (path) return path;
  }
  throw new ElementEditError(`The slide with id ${slideId} is not in the presentation.`);
}

export interface SlideObjectEdit {
  slideId: string;
  objectId: string;
  newText: string;
}

function shapeRange(xml: string, objectId: string): { start: number; end: number } {
  const objects = new Set(["p:sp", "p:pic", "p:graphicFrame", "p:cxnSp"]);
  const stack: Tag[] = [];
  for (const tag of tags(xml)) {
    if (objects.has(tag.name)) {
      if (!tag.closing && !tag.selfClosing) stack.push(tag);
      else if (tag.closing) stack.pop();
      continue;
    }
    if (tag.name === "p:cNvPr" && !tag.closing && attribute(tag.attributes, "id") === objectId) {
      const open = stack.at(-1);
      if (!open) break;
      if (open.name !== "p:sp") throw new ElementEditError("Only the text of shapes and text boxes can be edited.");
      return { start: open.start, end: elementEnd(xml, open) };
    }
  }
  throw new ElementEditError(`The object with id ${objectId} is not on the slide.`);
}

export function editPptxObjects(archive: OfficeArchive, edits: readonly SlideObjectEdit[]): Map<string, string> {
  const parts = new Map<string, string>();
  for (const edit of edits) {
    const path = slidePath(archive, edit.slideId);
    const xml = parts.get(path) ?? archive.read(path);
    if (xml === null) throw new ElementEditError("The slide has no data part.");
    const shape = shapeRange(xml, edit.objectId);
    const shapeXml = xml.slice(shape.start, shape.end);
    const bodyOpen = [...tags(shapeXml)].find((tag) => tag.name === "p:txBody" && !tag.closing);
    if (!bodyOpen) throw new ElementEditError("The shape has no text to replace.");
    const bodyEnd = elementEnd(shapeXml, bodyOpen);
    const body = shapeXml.slice(bodyOpen.start, bodyEnd);
    const paragraphTags = [...tags(body)].filter((tag) => tag.name === "a:p" && !tag.closing);
    if (paragraphTags.length === 0) throw new ElementEditError("The shape has no text paragraphs.");
    const paragraphs = paragraphTags.map((tag) => body.slice(tag.start, elementEnd(body, tag)));
    const first = paragraphTags[0]!.start;
    const last = paragraphTags.at(-1)!;
    const lastEnd = elementEnd(body, last);
    const built = edit.newText.split("\n").map((line, index) => {
      const template = paragraphs[Math.min(index, paragraphs.length - 1)]!;
      const pPr = /<a:pPr\b(?:[^>"']|"[^"]*"|'[^']*')*\/>|<a:pPr\b[\s\S]*?<\/a:pPr>/u.exec(template)?.[0] ?? "";
      const rPr = /<a:rPr\b(?:[^>"']|"[^"]*"|'[^']*')*\/>|<a:rPr\b[\s\S]*?<\/a:rPr>/u.exec(template)?.[0] ?? "";
      const endPr = /<a:endParaRPr\b(?:[^>"']|"[^"]*"|'[^']*')*\/>|<a:endParaRPr\b[\s\S]*?<\/a:endParaRPr>/u.exec(template)?.[0] ?? "";
      return `<a:p>${pPr}<a:r>${rPr}<a:t>${escapeXmlText(line)}</a:t></a:r>${endPr}</a:p>`;
    });
    const nextBody = body.slice(0, first) + built.join("") + body.slice(lastEnd);
    const nextShape = shapeXml.slice(0, bodyOpen.start) + nextBody + shapeXml.slice(bodyEnd);
    parts.set(path, xml.slice(0, shape.start) + nextShape + xml.slice(shape.end));
  }
  return parts;
}
