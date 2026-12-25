// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Package-level helpers for template-preserving PowerPoint revisions (specs/document-reading.md,
// "Template-preserving revisions"): a staged view over the reference package, relationships, content
// types, images and balanced element ranges. Used by `pptx-template-writer.ts` only.
import { OfficeArchive, OfficeDocumentError, attribute, decodeXmlText, xmlTokens } from "./office-archive.js";
import { escapeXmlText, rewriteZip } from "./element-edit-office.js";

export const PPTX_REVISION_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const REL_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';

export class PptxRevisionError extends Error {}

export interface PptxImageInput {
  bytes: Uint8Array;
  /** Alternative text written to the picture. */
  description: string;
}

// ---------------------------------------------------------------------------------------------
// Package model
// ---------------------------------------------------------------------------------------------

export interface Relationship {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

export function relsPathFor(part: string): string {
  const index = part.lastIndexOf("/");
  return index < 0 ? `_rels/${part}.rels` : `${part.slice(0, index)}/_rels/${part.slice(index + 1)}.rels`;
}

export function relativeTarget(fromPart: string, toPart: string): string {
  const from = fromPart.split("/").slice(0, -1);
  const to = toPart.split("/");
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common += 1;
  return [...Array<string>(from.length - common).fill(".."), ...to.slice(common)].join("/");
}

export function parseRelationships(xml: string | null): Relationship[] {
  if (xml === null) return [];
  const list: Relationship[] = [];
  for (const token of xmlTokens(xml)) {
    if (token.name !== "Relationship" || token.closing) continue;
    const id = attribute(token.attributes, "Id") ?? "";
    const target = attribute(token.attributes, "Target") ?? "";
    if (id && target) {
      list.push({ id, type: attribute(token.attributes, "Type") ?? "", target, external: attribute(token.attributes, "TargetMode") === "External" });
    }
  }
  return list;
}

export function serializeRelationships(list: readonly Relationship[]): string {
  const body = list
    .map((rel) => `<Relationship Id="${escapeAttr(rel.id)}" Type="${escapeAttr(rel.type)}" Target="${escapeAttr(rel.target)}"${rel.external ? ' TargetMode="External"' : ""}/>`)
    .join("");
  return `${REL_HEAD}${body}</Relationships>`;
}

export function escapeAttr(text: string): string {
  return escapeXmlText(text).replace(/"/gu, "&quot;");
}

export function nextRelationshipId(list: readonly Relationship[]): string {
  let n = 1;
  const ids = new Set(list.map((rel) => rel.id));
  while (ids.has(`rId${n}`)) n += 1;
  return `rId${n}`;
}

/** A mutable view over the reference: text parts and binary parts staged for the output package. */
export class PackageDraft {
  readonly text = new Map<string, string>();
  readonly binary = new Map<string, Uint8Array>();
  readonly removed = new Set<string>();
  readonly sourceNames: Set<string>;

  constructor(readonly archive: OfficeArchive) {
    this.sourceNames = new Set(archive.names());
  }

  has(name: string): boolean {
    if (this.removed.has(name)) return false;
    return this.text.has(name) || this.binary.has(name) || this.sourceNames.has(name);
  }

  names(): string[] {
    const all = new Set([...this.sourceNames, ...this.text.keys(), ...this.binary.keys()]);
    return [...all].filter((name) => !this.removed.has(name));
  }

  read(name: string): string | null {
    if (this.removed.has(name)) return null;
    return this.text.get(name) ?? this.archive.read(name);
  }

  readBytes(name: string): Uint8Array | null {
    if (this.removed.has(name)) return null;
    const staged = this.binary.get(name);
    if (staged) return staged;
    const text = this.text.get(name);
    if (text !== undefined) return new TextEncoder().encode(text);
    return this.archive.readBytes(name);
  }

  write(name: string, xml: string): void {
    this.removed.delete(name);
    this.text.set(name, xml);
  }

  writeBytes(name: string, bytes: Uint8Array): void {
    this.removed.delete(name);
    this.binary.set(name, bytes);
  }

  remove(name: string): void {
    this.text.delete(name);
    this.binary.delete(name);
    if (this.sourceNames.has(name)) this.removed.add(name);
  }

  rels(part: string): Relationship[] {
    return parseRelationships(this.read(relsPathFor(part)));
  }

  setRels(part: string, list: readonly Relationship[]): void {
    this.write(relsPathFor(part), serializeRelationships(list));
  }

  freeName(prefix: string, extension: string): string {
    let n = 1;
    while (this.has(`${prefix}${n}${extension}`)) n += 1;
    return `${prefix}${n}${extension}`;
  }

  build(source: Uint8Array): Buffer {
    const replacements = new Map<string, string | Uint8Array>();
    const additions = new Map<string, string | Uint8Array>();
    for (const [name, value] of [...this.text, ...this.binary]) {
      if (this.sourceNames.has(name)) replacements.set(name, value);
      else additions.set(name, value);
    }
    return rewriteZip(source, replacements, { additions, removals: this.removed });
  }
}

// ---------------------------------------------------------------------------------------------
// Content types
// ---------------------------------------------------------------------------------------------

export function addOverride(draft: PackageDraft, part: string, contentType: string): void {
  const xml = draft.read("[Content_Types].xml");
  if (xml === null) throw new OfficeDocumentError("The presentation has no [Content_Types].xml part.");
  if (xml.includes(`PartName="/${part}"`)) return;
  draft.write("[Content_Types].xml", xml.replace("</Types>", `<Override PartName="/${escapeAttr(part)}" ContentType="${contentType}"/></Types>`));
}

export function removeOverride(draft: PackageDraft, part: string): void {
  const xml = draft.read("[Content_Types].xml");
  if (xml === null) return;
  const escaped = part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  draft.write("[Content_Types].xml", xml.replace(new RegExp(`<Override\\s+PartName="/${escaped}"[^>]*/>`, "u"), ""));
}

export function ensureDefault(draft: PackageDraft, extension: string, contentType: string): void {
  const xml = draft.read("[Content_Types].xml");
  if (xml === null) throw new OfficeDocumentError("The presentation has no [Content_Types].xml part.");
  if (new RegExp(`<Default\\s+Extension="${extension}"`, "iu").test(xml)) return;
  draft.write("[Content_Types].xml", xml.replace(/(<Types\b[^>]*>)/u, `$1<Default Extension="${extension}" ContentType="${contentType}"/>`));
}

// ---------------------------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------------------------

export interface ImageInfo {
  extension: "png" | "jpeg";
  contentType: string;
  width: number;
  height: number;
}

/** Format and pixel size of a PNG or baseline/progressive JPEG; anything else is refused. */
export function imageInfo(bytes: Uint8Array): ImageInfo {
  if (bytes.length > PPTX_REVISION_MAX_IMAGE_BYTES) throw new PptxRevisionError("The image is larger than 20 MiB.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452) {
    return { extension: "png", contentType: "image/png", width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1]!;
      const length = view.getUint16(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { extension: "jpeg", contentType: "image/jpeg", width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  throw new PptxRevisionError("Only PNG and JPEG images can be placed in a revision.");
}

export function addMedia(draft: PackageDraft, image: PptxImageInput): { part: string; info: ImageInfo } {
  const info = imageInfo(image.bytes);
  const part = draft.freeName("ppt/media/image", `.${info.extension}`);
  draft.writeBytes(part, image.bytes);
  ensureDefault(draft, info.extension, info.contentType);
  return { part, info };
}

export interface Box {
  x: number;
  y: number;
  cx: number;
  cy: number;
}

export function fitInside(box: Box, info: ImageInfo): Box {
  if (info.width <= 0 || info.height <= 0 || box.cx <= 0 || box.cy <= 0) return box;
  const scale = Math.min(box.cx / info.width, box.cy / info.height);
  const cx = Math.round(info.width * scale);
  const cy = Math.round(info.height * scale);
  return { x: box.x + Math.round((box.cx - cx) / 2), y: box.y + Math.round((box.cy - cy) / 2), cx, cy };
}

export function xfrmOf(xml: string): Box | null {
  const match = /<a:off\s+x="(-?\d+)"\s+y="(-?\d+)"\s*\/>\s*<a:ext\s+cx="(\d+)"\s+cy="(\d+)"\s*\/>/u.exec(xml);
  return match ? { x: Number(match[1]), y: Number(match[2]), cx: Number(match[3]), cy: Number(match[4]) } : null;
}

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

/** `[start, end)` ranges of the top-level elements named `name` (balanced, no nesting of the same name assumed beyond depth). */
export function elementRanges(xml: string, name: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const open = new RegExp(`<${name}[\\s>/]`, "gu");
  const close = `</${name}>`;
  for (let match = open.exec(xml); match; match = open.exec(xml)) {
    const start = match.index;
    const tagEnd = xml.indexOf(">", start);
    if (xml[tagEnd - 1] === "/") {
      ranges.push({ start, end: tagEnd + 1 });
      continue;
    }
    let depth = 1;
    let cursor = tagEnd + 1;
    while (depth > 0) {
      open.lastIndex = cursor;
      const nextOpen = open.exec(xml);
      const nextClose = xml.indexOf(close, cursor);
      if (nextClose < 0) throw new OfficeDocumentError(`An element ${name} is not closed.`);
      if (nextOpen && nextOpen.index < nextClose) {
        const innerEnd = xml.indexOf(">", nextOpen.index);
        if (xml[innerEnd - 1] !== "/") depth += 1;
        cursor = innerEnd + 1;
      } else {
        depth -= 1;
        cursor = nextClose + close.length;
      }
    }
    ranges.push({ start, end: cursor });
    open.lastIndex = cursor;
  }
  return ranges;
}


export interface SlideEntry {
  sldId: string;
  relId: string;
  part: string;
}

export function shapeByName(xml: string, kinds: readonly string[], name: string): { start: number; end: number; xml: string } {
  for (const kind of kinds) {
    for (const range of elementRanges(xml, kind)) {
      const shape = xml.slice(range.start, range.end);
      const cNvPr = /<p:cNvPr\b([^>]*)>/u.exec(shape);
      if (cNvPr && decodeXmlText(attribute(cNvPr[1]!.replace(/\/$/u, ""), "name") ?? "") === name) return { ...range, xml: shape };
    }
  }
  throw new PptxRevisionError(`No ${kinds.join(" or ")} named "${name}" is on that slide.`);
}

