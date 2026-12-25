// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Zero-dependency OOXML ZIP/XML metadata inspector and lightweight presentation preview engine
// (specs/macos-native-preview-and-ui-diet.md).

import { buildPresentationPageElements } from "@/presentation/presentationElementModel.js";
import type {
  PresentationPageElement,
  PresentationPreviewDocument,
  PresentationPreviewEngine,
  PresentationRenderHandle,
  PresentationRenderOptions,
} from "@/presentation/types.js";

const DEFAULT_SLIDE_WIDTH = 960;
const DEFAULT_SLIDE_HEIGHT = 540;
const EMU_PER_PIXEL = 9_525;
const MAX_ZIP_ENTRIES = 2_048;
const MAX_XML_ENTRY_BYTES = 512 * 1024;
const utf8Decoder = new TextDecoder("utf-8");

export interface OoxmlZipEntry {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export interface OfficeContainerSummary {
  readonly containerFormat: "ooxml-zip" | "ole2-compound" | "raw";
  readonly entryCount: number;
  readonly worksheetCount: number;
  readonly slideCount: number;
  readonly mediaCount: number;
  readonly hasWordBody: boolean;
  readonly title?: string;
  readonly creator?: string;
  readonly sheetNames: readonly string[];
  readonly previewLines: readonly string[];
}

export function formatOfficeByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function decodeXmlEntities(raw: string): string {
  return raw
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&#10;", "\n")
    .replaceAll("&#13;", "")
    .replaceAll("&amp;", "&");
}

function isOle2CompoundBuffer(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 8) return false;
  const view = new DataView(buffer);
  return view.getUint32(0, false) === 0xd0cf11e0 && view.getUint32(4, false) === 0xa1b11ae1;
}

export function readOoxmlZipDirectory(buffer: ArrayBuffer): ReadonlyMap<string, OoxmlZipEntry> | null {
  if (buffer.byteLength < 22) return null;
  const view = new DataView(buffer);
  const minOffset = Math.max(0, buffer.byteLength - 65_557);
  let eocdOffset = -1;
  for (let pos = buffer.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const entryTotal = Math.min(view.getUint16(eocdOffset + 10, true), MAX_ZIP_ENTRIES);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset + cdSize > buffer.byteLength) return null;

  const entries = new Map<string, OoxmlZipEntry>();
  let ptr = cdOffset;
  for (let index = 0; index < entryTotal && ptr + 46 <= cdOffset + cdSize; index += 1) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compressedSize = view.getUint32(ptr + 20, true);
    const uncompressedSize = view.getUint32(ptr + 24, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);
    if (ptr + 46 + nameLen > buffer.byteLength) break;
    const name = utf8Decoder.decode(new Uint8Array(buffer, ptr + 46, nameLen));
    entries.set(name, { name, method, compressedSize, uncompressedSize, localHeaderOffset });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function getEntryCompressedSlice(buffer: ArrayBuffer, entry: OoxmlZipEntry): Uint8Array<ArrayBuffer> | null {
  if (entry.uncompressedSize > MAX_XML_ENTRY_BYTES || entry.localHeaderOffset + 30 > buffer.byteLength) {
    return null;
  }
  const view = new DataView(buffer);
  if (view.getUint32(entry.localHeaderOffset, true) !== 0x04034b50) return null;
  const nameLen = view.getUint16(entry.localHeaderOffset + 26, true);
  const extraLen = view.getUint16(entry.localHeaderOffset + 28, true);
  const start = entry.localHeaderOffset + 30 + nameLen + extraLen;
  if (start + entry.compressedSize > buffer.byteLength) return null;
  return new Uint8Array(buffer, start, entry.compressedSize);
}

export async function readOoxmlZipEntryText(
  buffer: ArrayBuffer,
  entry: OoxmlZipEntry | undefined,
): Promise<string | null> {
  if (!entry) return null;
  const slice = getEntryCompressedSlice(buffer, entry);
  if (!slice) return null;
  if (entry.method === 0) return utf8Decoder.decode(slice);
  if (entry.method !== 8 || typeof DecompressionStream !== "function") return null;
  try {
    const stream = new Blob([slice]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_XML_ENTRY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return utf8Decoder.decode(merged);
  } catch {
    return null;
  }
}

export function inspectOfficeContainerSync(buffer: ArrayBuffer): OfficeContainerSummary {
  const entries = readOoxmlZipDirectory(buffer);
  if (!entries) {
    return {
      containerFormat: isOle2CompoundBuffer(buffer) ? "ole2-compound" : "raw",
      entryCount: 0,
      worksheetCount: 0,
      slideCount: 0,
      mediaCount: 0,
      hasWordBody: false,
      sheetNames: [],
      previewLines: [],
    };
  }
  let worksheetCount = 0;
  let slideCount = 0;
  let mediaCount = 0;
  for (const name of entries.keys()) {
    if (/^xl\/worksheets\/sheet\d+\.xml$/iu.test(name)) worksheetCount += 1;
    else if (/^ppt\/slides\/slide\d+\.xml$/iu.test(name)) slideCount += 1;
    else if (/^(?:word|xl|ppt)\/media\//iu.test(name)) mediaCount += 1;
  }
  return {
    containerFormat: "ooxml-zip",
    entryCount: entries.size,
    worksheetCount,
    slideCount,
    mediaCount,
    hasWordBody: entries.has("word/document.xml"),
    sheetNames: [],
    previewLines: [],
  };
}

function matchFirstTagText(xml: string, tagPattern: RegExp): string | undefined {
  const value = tagPattern.exec(xml)?.[1]?.trim();
  return value ? decodeXmlEntities(value) : undefined;
}

export async function inspectOfficeContainerAsync(
  buffer: ArrayBuffer,
  kind: "excel" | "docx" | "doc" | "pptx",
): Promise<OfficeContainerSummary> {
  const base = inspectOfficeContainerSync(buffer);
  const entries = readOoxmlZipDirectory(buffer);
  if (!entries) return base;

  const coreXml = await readOoxmlZipEntryText(buffer, entries.get("docProps/core.xml"));
  const title = coreXml ? matchFirstTagText(coreXml, /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/iu) : undefined;
  const creator = coreXml ? matchFirstTagText(coreXml, /<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/iu) : undefined;
  const sheetNames: string[] = [];
  const previewLines: string[] = [];

  if (kind === "excel") {
    const workbookXml = await readOoxmlZipEntryText(buffer, entries.get("xl/workbook.xml"));
    if (workbookXml) {
      for (const match of workbookXml.matchAll(/<sheet\b[^>]*?\bname="([^"]+)"/giu)) {
        if (match[1]) sheetNames.push(decodeXmlEntities(match[1]));
      }
    }
    const stringsXml = await readOoxmlZipEntryText(buffer, entries.get("xl/sharedStrings.xml"));
    if (stringsXml) {
      for (const match of stringsXml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/giu)) {
        const text = decodeXmlEntities(match[1] ?? "").trim();
        if (text && previewLines.length < 12) previewLines.push(text);
      }
    }
  } else if (kind === "docx" || kind === "doc") {
    const docXml = await readOoxmlZipEntryText(buffer, entries.get("word/document.xml"));
    if (docXml) {
      for (const paragraph of docXml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/giu)) {
        const runs = [...(paragraph[1] ?? "").matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/giu)]
          .map((item) => decodeXmlEntities(item[1] ?? ""))
          .join("")
          .trim();
        if (runs && previewLines.length < 10) previewLines.push(runs);
      }
    }
  }

  return {
    ...base,
    ...(title ? { title } : {}),
    ...(creator ? { creator } : {}),
    sheetNames,
    previewLines,
  };
}

interface ParsedSlideSummary {
  readonly slidePath: string;
  readonly shapes: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly text: string;
  }>;
}

function parseSlideXml(slidePath: string, xml: string, pageWidth: number): ParsedSlideSummary {
  const shapes: Array<{ id: string; name: string; x: number; y: number; w: number; h: number; text: string }> = [];
  let fallbackIndex = 0;
  for (const spMatch of xml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/giu)) {
    const body = spMatch[1] ?? "";
    const paragraphs = [...body.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/giu)]
      .map((para) =>
        [...(para[1] ?? "").matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/giu)]
          .map((run) => decodeXmlEntities(run[1] ?? ""))
          .join("")
          .trim(),
      )
      .filter(Boolean);
    const text = paragraphs.join("\n").trim();
    if (!text) continue;
    const cNvPr = /<p:cNvPr\b[^>]*?\bid="(\d+)"[^>]*?\bname="([^"]*)"/iu.exec(body);
    const off = /<a:off\b[^>]*?\bx="(-?\d+)"[^>]*?\by="(-?\d+)"/iu.exec(body);
    const ext = /<a:ext\b[^>]*?\bcx="(\d+)"[^>]*?\bcy="(\d+)"/iu.exec(body);
    const id = cNvPr?.[1] ?? String(fallbackIndex + 1);
    const name = decodeXmlEntities(cNvPr?.[2] || `Shape ${fallbackIndex + 1}`);
    const x = off ? Math.max(0, Math.round(Number(off[1]) / EMU_PER_PIXEL)) : 48;
    const y = off ? Math.max(0, Math.round(Number(off[2]) / EMU_PER_PIXEL)) : 48 + fallbackIndex * 72;
    const w = ext ? Math.max(64, Math.round(Number(ext[1]) / EMU_PER_PIXEL)) : Math.max(160, pageWidth - 96);
    const h = ext ? Math.max(32, Math.round(Number(ext[2]) / EMU_PER_PIXEL)) : 56;
    shapes.push({ id, name, x, y, w, h, text });
    fallbackIndex += 1;
  }
  return { slidePath, shapes };
}

class LightweightPresentationDocument implements PresentationPreviewDocument {
  readonly pageCount: number;
  readonly pageSize: { width: number; height: number };
  private readonly activeHandles = new Set<PresentationRenderHandle>();
  private readonly elementCache = new Map<number, readonly PresentationPageElement[]>();
  private disposed = false;

  constructor(
    pageSize: { width: number; height: number },
    private readonly slides: readonly ParsedSlideSummary[],
  ) {
    this.pageCount = slides.length;
    this.pageSize = pageSize;
  }

  getPageElements(pageIndex: number): readonly PresentationPageElement[] {
    if (this.disposed) throw new Error("Presentation preview document has been disposed");
    const cached = this.elementCache.get(pageIndex);
    if (cached) return cached;
    const slide = this.slides[pageIndex];
    if (!slide) throw new RangeError(`Presentation page index is out of range: ${pageIndex}`);
    const elements = buildPresentationPageElements({
      slideIndex: pageIndex,
      slidePart: slide.slidePath,
      nodes: slide.shapes.map((shape) => ({
        id: shape.id,
        name: shape.name,
        nodeType: "shape" as const,
        position: { x: shape.x, y: shape.y },
        size: { w: shape.w, h: shape.h },
        text: shape.text,
      })),
      groupTextEntries: [],
    });
    this.elementCache.set(pageIndex, elements);
    return elements;
  }

  renderPage(
    pageIndex: number,
    container: HTMLElement,
    _options?: PresentationRenderOptions,
  ): PresentationRenderHandle {
    if (this.disposed) throw new Error("Presentation preview document has been disposed");
    const slide = this.slides[pageIndex];
    if (!slide) throw new RangeError(`Presentation page index is out of range: ${pageIndex}`);

    const doc = container.ownerDocument;
    const root = doc.createElement("div");
    root.style.width = `${this.pageSize.width}px`;
    root.style.height = `${this.pageSize.height}px`;
    root.style.boxSizing = "border-box";
    root.style.padding = "32px";
    root.style.overflow = "hidden";
    root.setAttribute("data-pptx-lightweight-slide", String(pageIndex + 1));

    const header = doc.createElement("p");
    header.textContent = `Slide ${pageIndex + 1}`;
    header.style.margin = "0 0 12px 0";
    header.style.opacity = "0.65";
    root.append(header);

    if (slide.shapes.length === 0) {
      const empty = doc.createElement("p");
      empty.textContent = "No extractable text on this slide — open in macOS Quick Look for full visual fidelity.";
      empty.style.opacity = "0.7";
      root.append(empty);
    } else {
      for (const shape of slide.shapes) {
        const block = doc.createElement("p");
        block.textContent = shape.text;
        block.style.margin = "0 0 10px 0";
        block.style.whiteSpace = "pre-wrap";
        root.append(block);
      }
    }

    container.append(root);
    let handleDisposed = false;
    const handle: PresentationRenderHandle = {
      ready: Promise.resolve(),
      dispose: () => {
        if (handleDisposed) return;
        handleDisposed = true;
        root.remove();
        this.activeHandles.delete(handle);
      },
    };
    this.activeHandles.add(handle);
    return handle;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const handle of [...this.activeHandles]) handle.dispose();
    this.activeHandles.clear();
    this.elementCache.clear();
  }
}

export const pptxRendererPreviewEngine: PresentationPreviewEngine = {
  async open(data: ArrayBuffer): Promise<PresentationPreviewDocument> {
    const entries = readOoxmlZipDirectory(data);
    if (!entries) {
      return new LightweightPresentationDocument(
        { width: DEFAULT_SLIDE_WIDTH, height: DEFAULT_SLIDE_HEIGHT },
        [],
      );
    }

    let width = DEFAULT_SLIDE_WIDTH;
    let height = DEFAULT_SLIDE_HEIGHT;
    const presentationXml = await readOoxmlZipEntryText(data, entries.get("ppt/presentation.xml"));
    const sizeMatch = presentationXml
      ? /<p:sldSz\b[^>]*?\bcx="(\d+)"[^>]*?\bcy="(\d+)"/iu.exec(presentationXml)
      : null;
    if (sizeMatch) {
      width = Math.max(240, Math.round(Number(sizeMatch[1]) / EMU_PER_PIXEL));
      height = Math.max(180, Math.round(Number(sizeMatch[2]) / EMU_PER_PIXEL));
    }

    const slideEntries = [...entries.values()]
      .map((entry) => {
        const match = /^ppt\/slides\/slide(\d+)\.xml$/iu.exec(entry.name);
        return match ? { index: Number(match[1]), entry } : null;
      })
      .filter((item): item is { index: number; entry: OoxmlZipEntry } => item !== null)
      .sort((left, right) => left.index - right.index);

    const slides: ParsedSlideSummary[] = [];
    for (const { entry } of slideEntries) {
      const xml = await readOoxmlZipEntryText(data, entry);
      slides.push(xml ? parseSlideXml(entry.name, xml, width) : { slidePath: entry.name, shapes: [] });
    }

    return new LightweightPresentationDocument({ width, height }, slides);
  },
};
