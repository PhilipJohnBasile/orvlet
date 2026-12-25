// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Git LFS pointer files (specs/git-lfs-pointer-card.md): a tiny text file that stands in for a large file the
// repository keeps in Git LFS. Pure parsing; the card that shows one is `LfsPointerCard`.
export interface LfsPointer {
  /** Object id without the `sha256:` prefix. */
  oid: string;
  /** Size of the real file in bytes. */
  size: number;
}

const VERSION = /^version https:\/\/git-lfs\.github\.com\/spec\/v1$/u;
const OID = /^oid sha256:([0-9a-f]{64})$/u;
const SIZE = /^size (\d{1,15})$/u;
/** The pointer format is at most a few hundred bytes; anything bigger is a real file. */
const MAX_POINTER_CHARS = 1_024;

export function parseLfsPointer(text: string | null | undefined): LfsPointer | null {
  if (!text || text.length > MAX_POINTER_CHARS) return null;
  const lines = text.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n");
  if (lines.length < 3 || !VERSION.test(lines[0] ?? "")) return null;
  let oid: string | null = null;
  let size: number | null = null;
  for (const line of lines.slice(1)) {
    const oidMatch = OID.exec(line);
    const sizeMatch = SIZE.exec(line);
    if (oidMatch) oid = oidMatch[1]!;
    else if (sizeMatch) size = Number(sizeMatch[1]);
    else if (!/^[a-z][a-z0-9.-]* .+$/u.test(line)) return null;
  }
  return oid !== null && size !== null ? { oid, size } : null;
}

export function formatLfsSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} bytes`;
}
