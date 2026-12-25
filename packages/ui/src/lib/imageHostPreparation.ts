// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3133: which composer images the host converts or downscales instead of refusing. Pure.
import { isImageFile } from "@/lib/imageAttachmentFiles.js";

const HEIC_EXTENSION = /\.(heic|heif)$/iu;
const DOWNSCALABLE_EXTENSION = /\.(png|jpe?g|webp|bmp|tiff?)$/iu;

export type HostImagePreparation = "convert" | "downscale";

export function isHeicImageFile(file: Pick<File, "name" | "type">): boolean {
  const type = file.type.toLowerCase();
  return type === "image/heic" || type === "image/heif" || HEIC_EXTENSION.test(file.name);
}

/** "convert": HEIC/HEIF becomes JPEG. "downscale": a still image over the limit is shrunk to fit. Otherwise null. */
export function hostImagePreparationFor(file: Pick<File, "name" | "type" | "size">, maxBytes: number): HostImagePreparation | null {
  if (!isImageFile(file)) return null;
  if (isHeicImageFile(file)) return "convert";
  if (file.size > maxBytes && DOWNSCALABLE_EXTENSION.test(file.name)) return "downscale";
  return null;
}
