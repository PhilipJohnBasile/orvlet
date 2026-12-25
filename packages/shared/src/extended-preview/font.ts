// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Font file validator and SFNT metadata parser (.ttf/.otf/.woff/.woff2)
// (specs/file-preview.md, row 3293).

export const FONT_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;

export interface FontPreviewMetadata {
  readonly format: "ttf" | "otf" | "woff" | "woff2";
  readonly mimeType: string;
  readonly familyName: string | null;
  readonly subfamilyName: string | null;
  readonly fullName: string | null;
  readonly version: string | null;
  readonly glyphCount: number | null;
  readonly byteLength: number;
}

function parseSfntMetadata(bytes: Uint8Array): {
  familyName: string | null;
  subfamilyName: string | null;
  fullName: string | null;
  version: string | null;
  glyphCount: number | null;
} {
  if (bytes.byteLength < 12) {
    return { familyName: null, subfamilyName: null, fullName: null, version: null, glyphCount: null };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = view.getUint16(4, false);
  let nameOffset = 0;
  let nameLen = 0;
  let maxpOffset = 0;
  for (let i = 0; i < numTables && 12 + (i + 1) * 16 <= bytes.byteLength; i += 1) {
    const pos = 12 + i * 16;
    const tag = String.fromCharCode(bytes[pos]!, bytes[pos + 1]!, bytes[pos + 2]!, bytes[pos + 3]!);
    const off = view.getUint32(pos + 8, false);
    const len = view.getUint32(pos + 12, false);
    if (tag === "name") {
      nameOffset = off;
      nameLen = len;
    } else if (tag === "maxp") {
      maxpOffset = off;
    }
  }
  const glyphCount =
    maxpOffset > 0 && maxpOffset + 6 <= bytes.byteLength ? view.getUint16(maxpOffset + 4, false) : null;
  const names = new Map<number, string>();
  if (nameOffset > 0 && nameOffset + 6 <= bytes.byteLength && nameOffset + nameLen <= bytes.byteLength) {
    const count = view.getUint16(nameOffset + 2, false);
    const storageOffset = nameOffset + view.getUint16(nameOffset + 4, false);
    for (let i = 0; i < count && nameOffset + 6 + (i + 1) * 12 <= bytes.byteLength; i += 1) {
      const rec = nameOffset + 6 + i * 12;
      const platformId = view.getUint16(rec, false);
      const nameId = view.getUint16(rec + 6, false);
      const strLen = view.getUint16(rec + 8, false);
      const strOff = storageOffset + view.getUint16(rec + 10, false);
      if (strOff + strLen > bytes.byteLength || strLen === 0 || strLen > 512) continue;
      if (nameId !== 1 && nameId !== 2 && nameId !== 4 && nameId !== 5) continue;
      const slice = bytes.subarray(strOff, strOff + strLen);
      const decoded =
        platformId === 3 || platformId === 0
          ? new TextDecoder("utf-16be", { fatal: false }).decode(slice)
          : new TextDecoder("latin1", { fatal: false }).decode(slice);
      if (decoded.trim() && (!names.has(nameId) || platformId === 3)) names.set(nameId, decoded.trim());
    }
  }
  return {
    familyName: names.get(1) ?? null,
    subfamilyName: names.get(2) ?? null,
    fullName: names.get(4) ?? null,
    version: names.get(5) ?? null,
    glyphCount,
  };
}

/** Validates font file bytes (.ttf/.otf/.woff/.woff2) and extracts SFNT metadata where available. */
export function parseFontPreview(bytes: Uint8Array, fileName: string): FontPreviewMetadata {
  if (bytes.byteLength < 12) throw new Error("Font file is empty or truncated.");
  if (bytes.byteLength > FONT_PREVIEW_MAX_BYTES) throw new Error("Font previews are limited to 10 MiB.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sig = view.getUint32(0, false);
  const tag = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  let format: FontPreviewMetadata["format"];
  let mimeType: string;
  if (tag === "wOF2") {
    format = "woff2";
    mimeType = "font/woff2";
  } else if (tag === "wOFF") {
    format = "woff";
    mimeType = "font/woff";
  } else if (tag === "OTTO") {
    format = "otf";
    mimeType = "font/otf";
  } else if (sig === 0x00010000 || tag === "true" || tag === "typ1") {
    format = "ttf";
    mimeType = "font/ttf";
  } else {
    throw new Error(`"${fileName}" is not a recognized TTF, OTF, WOFF, or WOFF2 font.`);
  }
  const meta =
    format === "ttf" || format === "otf"
      ? parseSfntMetadata(bytes)
      : { familyName: null, subfamilyName: null, fullName: null, version: null, glyphCount: null };
  return { format, mimeType, ...meta, byteLength: bytes.byteLength };
}
