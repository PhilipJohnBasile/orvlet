// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * Formats a filesystem path onto one scannable line by preserving the leading root segment
 * and the trailing folder/file name, collapsing deep intermediate directories with an ellipsis.
 */
export function middleTruncatePath(rawPath: string, maxLength = 46): string {
  const path = rawPath.trim();
  if (path.length <= maxLength) return path;

  const separator = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const parts = path.split(separator).filter(Boolean);
  if (parts.length <= 2) {
    const head = Math.max(8, Math.floor((maxLength - 1) * 0.45));
    const tail = Math.max(8, maxLength - 1 - head);
    return `${path.slice(0, head)}…${path.slice(-tail)}`;
  }

  const leadingSlash = path.startsWith(separator) ? separator : "";
  const tail = parts.slice(-2).join(separator);
  const tailWithPrefix = `${leadingSlash ? `${leadingSlash}…` : "…"}${separator}${tail}`;
  if (tailWithPrefix.length <= maxLength) {
    const first = `${leadingSlash}${parts[0]}`;
    const candidate = `${first}${separator}…${separator}${tail}`;
    if (candidate.length <= maxLength) return candidate;
    return tailWithPrefix;
  }

  const last = parts[parts.length - 1] ?? path;
  const fallback = `${leadingSlash ? `${leadingSlash}…` : "…"}${separator}${last}`;
  if (fallback.length <= maxLength) return fallback;
  return `…${last.slice(-(maxLength - 1))}`;
}
