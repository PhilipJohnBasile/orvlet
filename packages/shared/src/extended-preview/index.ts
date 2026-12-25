// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Extended local file preview classifiers and pure bounded parsers (specs/file-preview.md, row 3293).

export {
  ARCHIVE_ENTRY_MAX_BYTES,
  ARCHIVE_MAX_ENTRIES,
  ARCHIVE_MAX_RATIO,
  EXTENDED_PREVIEW_MAX_BYTES,
  decompressStreamBounded,
  inspectArchivePreview,
  listBoundedZipRecords,
  readBoundedZipEntry,
  type ArchivePreviewBundle,
  type ArchivePreviewEntry,
} from "./archive.js";

export {
  parseEpubPreview,
  parseOpenDocumentPreview,
  type DocumentPreviewPage,
  type DocumentPreviewResult,
  type SpreadsheetPreviewSheet,
} from "./documents.js";

export { parseRtfPreview } from "./rtf.js";

export {
  FONT_PREVIEW_MAX_BYTES,
  parseFontPreview,
  type FontPreviewMetadata,
} from "./font.js";

export {
  TIFF_MAX_BYTES,
  TIFF_MAX_IFDS,
  TIFF_MAX_PIXELS,
  parseTiffPreview,
  type TiffPagePreview,
  type TiffPreviewResult,
} from "./media.js";

export type ExtendedFilePreviewKind =
  | "odt"
  | "ods"
  | "odp"
  | "rtf"
  | "epub"
  | "tiff"
  | "font"
  | "archive"
  | "sqlite";

const EXTENDED_PREVIEW_BY_EXTENSION: Readonly<Record<string, ExtendedFilePreviewKind>> = {
  ".odt": "odt",
  ".ods": "ods",
  ".odp": "odp",
  ".rtf": "rtf",
  ".epub": "epub",
  ".tif": "tiff",
  ".tiff": "tiff",
  ".ttf": "font",
  ".otf": "font",
  ".woff": "font",
  ".woff2": "font",
  ".zip": "archive",
  ".jar": "archive",
  ".tar": "archive",
  ".gz": "archive",
  ".tgz": "archive",
  ".sqlite": "sqlite",
  ".sqlite3": "sqlite",
  ".db": "sqlite",
};

/** Classifies a file path into its extended read-only preview kind, or null for standard viewers. */
export function getExtendedFilePreviewKind(path?: string): ExtendedFilePreviewKind | null {
  if (!path) return null;
  const lower = path.trim().toLowerCase();
  if (lower.endsWith(".tar.gz")) return "archive";
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return null;
  return EXTENDED_PREVIEW_BY_EXTENSION[lower.slice(dot)] ?? null;
}

const ARCHIVE_INLINE_IMAGE_MIMES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};

export function archiveEntryImageMimeType(path: string): string | null {
  const lower = path.trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 ? (ARCHIVE_INLINE_IMAGE_MIMES[lower.slice(dot)] ?? null) : null;
}
