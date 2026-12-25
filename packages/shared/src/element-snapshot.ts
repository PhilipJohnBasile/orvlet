// Element snapshots for element feedback (specs/element-feedback.md): the elements of one file's
// bytes (text, sheet cells, slide objects, HTML/SVG elements with an id, an image's or media file's
// hash and size). Node only (crypto and zlib through the Office reader); shared by the Local Host's
// comment store and the agent's EditDocumentElements tool so both see the same elements.
import { createHash } from "node:crypto";
import {
  ELEMENT_FEEDBACK_IMAGE_PREVIEW_MAX_BYTES,
  ELEMENT_FEEDBACK_MARKUP_SOURCE_MAX_CHARS,
  ELEMENT_FEEDBACK_TEXT_MAX_CHARS,
  elementSnapshotSchema,
  type ElementDocumentKind,
  type ElementSnapshot,
} from "./element-feedback.js";
import { csvTableToSheet, parseCsvTable } from "./csv-table.js";
import { NotebookParseError, parseNotebook } from "./notebook-model.js";
import { extractMarkupElements, mediaDurationMs } from "./element-feedback-markup.js";
import { extractPptxObjects, extractXlsxCells } from "./office-elements.js";
import { OfficeArchive, OfficeDocumentError, extractDocxText } from "./office-text.js";

/** A user-facing refusal (too long, unreadable as that kind of document). */
export class ElementSnapshotError extends Error {}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Width and height of a PNG, GIF, JPEG or WebP image (0×0 when the header is not understood). */
export function imageSize(bytes: Uint8Array): { width: number; height: number; mediaType: string } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452) {
    return { width: view.getUint32(16), height: view.getUint32(20), mediaType: "image/png" };
  }
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true), mediaType: "image/gif" };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1]!;
      const length = view.getUint16(offset + 2);
      // SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5), mediaType: "image/jpeg" };
      }
      offset += 2 + length;
    }
    return { width: 0, height: 0, mediaType: "image/jpeg" };
  }
  if (bytes.length >= 30 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8X") {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return { width, height, mediaType: "image/webp" };
    }
    if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff, mediaType: "image/webp" };
    if (chunk === "VP8L") {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, mediaType: "image/webp" };
    }
    return { width: 0, height: 0, mediaType: "image/webp" };
  }
  return { width: 0, height: 0, mediaType: "application/octet-stream" };
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".svg": "image/svg+xml",
  ".html": "text/html",
  ".htm": "text/html",
};

function mediaTypeFor(path: string, fallback: string): string {
  const lower = path.toLowerCase();
  const extension = Object.keys(MEDIA_TYPES).find((entry) => lower.endsWith(entry));
  return extension ? MEDIA_TYPES[extension]! : fallback;
}

/** The element snapshot of `bytes`, read as a file of `kind` at `path`. */
export function buildElementSnapshot(path: string, kind: ElementDocumentKind, bytes: Uint8Array): ElementSnapshot {
  const sha256 = sha256Hex(bytes);
  const base = { path, kind, sha256 } as const;
  const utf8 = () => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  try {
    switch (kind) {
      case "text": {
        const text = utf8();
        if (text.length > ELEMENT_FEEDBACK_TEXT_MAX_CHARS) throw new ElementSnapshotError("The text is longer than 2,000,000 characters.");
        return elementSnapshotSchema.parse({ ...base, text });
      }
      case "docx":
        return elementSnapshotSchema.parse({ ...base, text: extractDocxText(new OfficeArchive(bytes)).slice(0, ELEMENT_FEEDBACK_TEXT_MAX_CHARS) });
      case "xlsx":
        if (/\.(csv|tsv)$/iu.test(path)) return elementSnapshotSchema.parse({ ...base, sheets: [csvTableToSheet(parseCsvTable(path, utf8()))] });
        return elementSnapshotSchema.parse({ ...base, sheets: extractXlsxCells(new OfficeArchive(bytes)) });
      case "pdf":
        return elementSnapshotSchema.parse({
          ...base,
          pdf: {
            bytes: bytes.byteLength,
            ...(bytes.byteLength <= ELEMENT_FEEDBACK_IMAGE_PREVIEW_MAX_BYTES ? { previewBase64: Buffer.from(bytes).toString("base64") } : {}),
          },
        });
      case "notebook": {
        const source = utf8();
        if (source.length > ELEMENT_FEEDBACK_TEXT_MAX_CHARS * 10) throw new ElementSnapshotError("The notebook is too large.");
        try {
          return elementSnapshotSchema.parse({ ...base, notebook: parseNotebook(source) });
        } catch (error) {
          if (error instanceof NotebookParseError) throw new ElementSnapshotError(error.message);
          throw error;
        }
      }
      case "pptx":
        return elementSnapshotSchema.parse({ ...base, slides: extractPptxObjects(new OfficeArchive(bytes)) });
      case "markup": {
        const source = utf8();
        if (source.length > ELEMENT_FEEDBACK_MARKUP_SOURCE_MAX_CHARS) throw new ElementSnapshotError("The file is longer than 2,000,000 characters.");
        return elementSnapshotSchema.parse({
          ...base,
          elements: extractMarkupElements(source),
          markup: { mediaType: mediaTypeFor(path, "text/html"), source },
        });
      }
      case "media":
        return elementSnapshotSchema.parse({
          ...base,
          media: {
            durationMs: mediaDurationMs(bytes),
            mediaType: mediaTypeFor(path, "application/octet-stream"),
            ...(bytes.byteLength <= ELEMENT_FEEDBACK_IMAGE_PREVIEW_MAX_BYTES ? { previewBase64: Buffer.from(bytes).toString("base64") } : {}),
          },
        });
      case "image":
        return elementSnapshotSchema.parse({
          ...base,
          image: {
            ...imageSize(bytes),
            ...(bytes.byteLength <= ELEMENT_FEEDBACK_IMAGE_PREVIEW_MAX_BYTES ? { previewBase64: Buffer.from(bytes).toString("base64") } : {}),
          },
        });
    }
  } catch (error) {
    if (error instanceof ElementSnapshotError) throw error;
    if (error instanceof OfficeDocumentError) throw new ElementSnapshotError(error.message);
    throw new ElementSnapshotError("The file could not be read as that kind of document.");
  }
}
