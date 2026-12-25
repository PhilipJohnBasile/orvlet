// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure OpenZIM v5/v6 binary header, error, and HTML-to-text helpers (specs/hybrid-document-rag.md, row #3278).

export const ZIM_MAGIC = 0x044d495a;
export const ZIM_HEADER_BYTES = 80;
export const ZIM_MAX_FILE_BYTES = 16 * 1024 ** 3;
export const ZIM_MAX_MIME_LIST_BYTES = 256 * 1024;
export const ZIM_MAX_MIME_ENTRIES = 1_024;
export const ZIM_MAX_ENTRY_BYTES = 8_192;
export const ZIM_MAX_CLUSTER_BYTES = 16 * 1024 * 1024;
export const ZIM_MAX_ARTICLE_BYTES = 2 * 1024 * 1024;
export const ZIM_MAX_INDEXED_ARTICLES = 2_000;

export type ZimErrorCode =
  | "symlink_refused"
  | "secret_refused"
  | "not_regular_file"
  | "file_too_large"
  | "invalid_magic"
  | "unsupported_version"
  | "corrupt_archive"
  | "unsupported_compression"
  | "bounds_exceeded";

export class ZimArchiveError extends Error {
  constructor(
    public readonly code: ZimErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ZimArchiveError";
  }
}

export interface ZimHeader {
  magicNumber: number;
  majorVersion: number;
  minorVersion: number;
  uuid: string;
  articleCount: number;
  clusterCount: number;
  urlPtrPos: number;
  titlePtrPos: number | null;
  clusterPtrPos: number;
  mimeListPos: number;
  mainPage: number;
  layoutPage: number;
  checksumPos: number;
}

export interface ZimArticleEntry {
  kind: "article";
  index: number;
  mimeTypeIndex: number;
  mimeType: string;
  namespace: string;
  revision: number;
  clusterNumber: number;
  blobNumber: number;
  url: string;
  title: string;
}

export interface ZimRedirectEntry {
  kind: "redirect";
  index: number;
  namespace: string;
  revision: number;
  redirectIndex: number;
  url: string;
  title: string;
}

export interface ZimSpecialEntry {
  kind: "linktarget" | "deleted";
  index: number;
  namespace: string;
  revision: number;
  url: string;
  title: string;
}

export type ZimDirectoryEntry = ZimArticleEntry | ZimRedirectEntry | ZimSpecialEntry;

export interface ZimExtractedArticle {
  index: number;
  url: string;
  title: string;
  mimeType: string;
  text: string;
}

export const ZIM_COMPRESSION_NAMES: Readonly<Record<number, string>> = {
  0: "none",
  1: "none",
  2: "zlib",
  3: "bzip2",
  4: "lzma2/xz",
  5: "zstd",
};

/** The last cluster can be followed by directory entries before the checksum.
 * Locate the end of the first Zstandard frame without decoding its blocks. */
export function zimZstdFrame(bytes: Buffer): Buffer {
  if (bytes.length < 5 || bytes.readUInt32LE(0) !== 0xfd2fb528) {
    throw new ZimArchiveError("corrupt_archive", "Invalid Zstandard frame header.");
  }
  const flags = bytes[4]!;
  const singleSegment = (flags & 32) !== 0;
  const contentSizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][flags >>> 6]!;
  let pos = 5 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][flags & 3]! + contentSizeBytes;
  while (pos + 3 <= bytes.length) {
    const block = bytes.readUIntLE(pos, 3);
    const blockType = (block >>> 1) & 3;
    if (blockType === 3) throw new ZimArchiveError("corrupt_archive", "Reserved Zstandard block type.");
    pos += 3 + (blockType === 1 ? 1 : block >>> 3);
    if (block & 1) {
      if (flags & 4) pos += 4;
      if (pos <= bytes.length) return bytes.subarray(0, pos);
      break;
    }
  }
  throw new ZimArchiveError("bounds_exceeded", "Zstandard frame exceeds the available bounded cluster data.");
}

export function toSafeZimOffset(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZimArchiveError("corrupt_archive", `ZIM ${label} exceeds safe integer bounds.`);
  }
  return Number(value);
}

function formatUuid(bytes: Buffer): string {
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function parseZimHeader(buf: Buffer, fileSize: number): ZimHeader {
  if (buf.length < ZIM_HEADER_BYTES) {
    throw new ZimArchiveError("corrupt_archive", "ZIM archive is smaller than the 80-byte OpenZIM header.");
  }
  const magicNumber = buf.readUInt32LE(0);
  if (magicNumber !== ZIM_MAGIC) {
    throw new ZimArchiveError(
      "invalid_magic",
      `Invalid OpenZIM magic number 0x${magicNumber.toString(16)} (expected 0x${ZIM_MAGIC.toString(16)}).`,
    );
  }
  const majorVersion = buf.readUInt16LE(4);
  const minorVersion = buf.readUInt16LE(6);
  if (majorVersion !== 5 && majorVersion !== 6) {
    throw new ZimArchiveError(
      "unsupported_version",
      `Unsupported OpenZIM major version ${majorVersion}.${minorVersion} (supported: v5, v6).`,
    );
  }
  const header: ZimHeader = {
    magicNumber,
    majorVersion,
    minorVersion,
    uuid: formatUuid(buf.subarray(8, 24)),
    articleCount: buf.readUInt32LE(24),
    clusterCount: buf.readUInt32LE(28),
    urlPtrPos: toSafeZimOffset(buf.readBigUInt64LE(32), "urlPtrPos"),
    titlePtrPos: buf.readBigUInt64LE(40) === 0xffffffffffffffffn ? null : toSafeZimOffset(buf.readBigUInt64LE(40), "titlePtrPos"),
    clusterPtrPos: toSafeZimOffset(buf.readBigUInt64LE(48), "clusterPtrPos"),
    mimeListPos: toSafeZimOffset(buf.readBigUInt64LE(56), "mimeListPos"),
    mainPage: buf.readUInt32LE(64),
    layoutPage: buf.readUInt32LE(68),
    checksumPos: toSafeZimOffset(buf.readBigUInt64LE(72), "checksumPos"),
  };
  for (const [name, pos] of [
    ["urlPtrPos", header.urlPtrPos],
    ["titlePtrPos", header.titlePtrPos],
    ["clusterPtrPos", header.clusterPtrPos],
    ["mimeListPos", header.mimeListPos],
  ] as const) {
    if (pos !== null && (pos < ZIM_HEADER_BYTES || pos > fileSize)) {
      throw new ZimArchiveError("corrupt_archive", `ZIM ${name} (${pos}) lies outside file size (${fileSize}).`);
    }
  }
  if (header.urlPtrPos + header.articleCount * 8 > fileSize) {
    throw new ZimArchiveError("corrupt_archive", "ZIM URL pointer list extends past end of file.");
  }
  if (header.clusterPtrPos + header.clusterCount * 8 > fileSize) {
    throw new ZimArchiveError("corrupt_archive", "ZIM cluster pointer list extends past end of file.");
  }
  return header;
}

export function readZimCString(buf: Buffer, offset: number): { value: string; nextOffset: number } {
  const nul = buf.indexOf(0, offset);
  if (nul < 0) throw new ZimArchiveError("corrupt_archive", "Unterminated string in ZIM directory entry.");
  return { value: buf.subarray(offset, nul).toString("utf8"), nextOffset: nul + 1 };
}

/** Deterministic HTML-to-text converter for offline ZIM encyclopedia/docs indexing. */
export function extractPlainTextFromHtml(html: string): string {
  const withoutBlocks = html
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/giu, "\n")
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|blockquote|pre|hr)\b[^>]*>/giu, "\n")
    .replace(/<[^>]+>/gu, " ");
  const decoded = withoutBlocks
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&#(\d+);/gu, (_, code: string) => {
      const n = Number(code);
      return Number.isInteger(n) && n >= 32 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
    });
  return decoded
    .split("\n")
    .map((line) => line.replace(/[ \t\r]+/gu, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function isIndexableZimMime(mimeType: string): boolean {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return base === "text/html" || base === "text/plain" || base === "text/markdown";
}
