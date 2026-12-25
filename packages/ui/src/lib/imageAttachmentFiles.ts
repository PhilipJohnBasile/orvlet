// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reads the first bytes of an image `File` for the attachment guard (specs/image-attachment-guard.md). A
// file whose bytes cannot be read is refused as unreadable, never added silently.
import {
  IMAGE_HEADER_BYTES,
  checkImageAttachment,
  type ImageAttachmentCheck,
} from "@/lib/imageAttachmentGuard.js";

const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif|svg|ico)$/iu;

/** A file the composer treats as an image: an image type, or an image file extension. */
export function isImageFile(file: Pick<File, "name" | "type">): boolean {
  return file.type.toLowerCase().startsWith("image/") || IMAGE_EXTENSION.test(file.name);
}

export async function checkImageFile(file: File, maxBytes?: number): Promise<ImageAttachmentCheck | { ok: true; header?: undefined }> {
  if (!isImageFile(file)) return { ok: true };
  let head = new Uint8Array(0);
  try {
    head = new Uint8Array(await file.slice(0, IMAGE_HEADER_BYTES).arrayBuffer());
  } catch {
    return { ok: false, reason: "corrupt", message: `${file.name} could not be read. It may have been moved or deleted.` };
  }
  return checkImageAttachment({ name: file.name || "image", mimeType: file.type, sizeBytes: file.size, head, ...(maxBytes ? { maxBytes } : {}) });
}
