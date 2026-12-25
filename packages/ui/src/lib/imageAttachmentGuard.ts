// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Image attachments are checked before they join the composer (specs/image-attachment-guard.md, row 2083):
// an image that is too large, of a type no model reads, or not a readable image is refused with a visible
// reason instead of failing the task's next request. Pure; the composer reads the first bytes of the file.

/** The agent turns away inline images above this size (INLINE_MEDIA_ATTACHMENT_MAX_BYTES of the runtime). */
export const IMAGE_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
/** How many leading bytes the checker needs to read the format and size (a JPEG's SOF can sit later than a PNG's). */
export const IMAGE_HEADER_BYTES = 64 * 1024;

export type ImageFormat = "png" | "jpeg" | "gif" | "webp";

export interface ImageHeader {
  format: ImageFormat;
  width: number;
  height: number;
}

function u16be(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
}
function u16le(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}
function u32be(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) * 0x1000000) + (((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0));
}
function ascii(bytes: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...Array.from(bytes.slice(at, at + length)));
}

function pngHeader(bytes: Uint8Array): ImageHeader | null {
  if (bytes.length < 24 || ascii(bytes, 1, 3) !== "PNG" || ascii(bytes, 12, 4) !== "IHDR") return null;
  return { format: "png", width: u32be(bytes, 16), height: u32be(bytes, 20) };
}

function gifHeader(bytes: Uint8Array): ImageHeader | null {
  if (bytes.length < 10 || !ascii(bytes, 0, 6).startsWith("GIF8")) return null;
  return { format: "gif", width: u16le(bytes, 6), height: u16le(bytes, 8) };
}

function jpegHeader(bytes: Uint8Array): ImageHeader | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    // Start-of-frame markers carry the size: C0..CF except C4 (DHT), C8 (JPG) and CC (DAC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { format: "jpeg", height: u16be(bytes, at + 5), width: u16be(bytes, at + 7) };
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    at += 2 + u16be(bytes, at + 2);
  }
  return null;
}

function webpHeader(bytes: Uint8Array): ImageHeader | null {
  if (bytes.length < 30 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return null;
  const chunk = ascii(bytes, 12, 4);
  if (chunk === "VP8 ") return { format: "webp", width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
  if (chunk === "VP8L") {
    const bits = (bytes[21] ?? 0) | ((bytes[22] ?? 0) << 8) | ((bytes[23] ?? 0) << 16) | ((bytes[24] ?? 0) << 24);
    return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    const w = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16));
    const h = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16));
    return { format: "webp", width: w, height: h };
  }
  return null;
}

/** The format and pixel size from the first bytes of a file, or null when it is none of the supported images. */
export function readImageHeader(bytes: Uint8Array): ImageHeader | null {
  return pngHeader(bytes) ?? jpegHeader(bytes) ?? gifHeader(bytes) ?? webpHeader(bytes);
}

export type ImageRejectionReason = "too-large" | "unsupported" | "corrupt";

export type ImageAttachmentCheck = { ok: true; header: ImageHeader } | { ok: false; reason: ImageRejectionReason; message: string };

const SUPPORTED_MIME = new Set(["image/png", "image/jpeg", "image/jpg", "image/pjpeg", "image/x-png", "image/gif", "image/webp"]);
const SUPPORTED_EXTENSION = /\.(png|jpe?g|gif|webp)$/iu;

export function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

/**
 * Checks one image file: its size, that its type is one a model reads (PNG, JPEG, GIF, WebP) and that its
 * header is a readable image with a size. `head` holds the file's first bytes.
 */
export function checkImageAttachment(input: {
  name: string;
  mimeType: string;
  sizeBytes: number;
  head: Uint8Array;
  /** The user's limit for one image (Settings), in bytes; the agent's inline limit when omitted. */
  maxBytes?: number;
}): ImageAttachmentCheck {
  const maxBytes = input.maxBytes ?? IMAGE_ATTACHMENT_MAX_BYTES;
  if (input.sizeBytes > maxBytes) {
    return {
      ok: false,
      reason: "too-large",
      message: `${input.name} is ${formatMegabytes(input.sizeBytes)}, more than the ${formatMegabytes(maxBytes)} limit for images. Change the limit in Settings.`,
    };
  }
  const header = readImageHeader(input.head);
  const claimedSupported = SUPPORTED_MIME.has(input.mimeType.toLowerCase()) || SUPPORTED_EXTENSION.test(input.name);
  if (!header && !claimedSupported) {
    return { ok: false, reason: "unsupported", message: `${input.name} is not a PNG, JPEG, GIF or WebP image, which are the types models read.` };
  }
  if (!header || header.width <= 0 || header.height <= 0) {
    return { ok: false, reason: "corrupt", message: `${input.name} could not be read as an image. The file may be damaged.` };
  }
  return { ok: true, header };
}
