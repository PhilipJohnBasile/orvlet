// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Any file type can be attached up to a stated size (specs/file-attachments-any-type.md, row 2510). Pure.

/** The largest file the composer accepts, of any type. */
export const FILE_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

function formatMb(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/** A plain refusal message when the file is over the limit, else null. */
export function fileAttachmentSizeProblem(name: string, sizeBytes: number): string | null {
  if (sizeBytes <= FILE_ATTACHMENT_MAX_BYTES) return null;
  return `${name} is ${formatMb(sizeBytes)}, more than the ${formatMb(FILE_ATTACHMENT_MAX_BYTES)} limit for attachments.`;
}
