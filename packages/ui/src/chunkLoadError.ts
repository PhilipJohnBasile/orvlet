// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Recognizes a lazily loaded panel that failed to import, typically because an update replaced the
// chunk file (specs/stale-chunk-recovery.md). Retrying re-renders with the same stale module
// reference, so the error boundary offers Reload for these errors.

const CHUNK_ERROR_PATTERNS: readonly RegExp[] = [
  /failed to fetch dynamically imported module/iu,
  /error loading dynamically imported module/iu,
  /importing a module script failed/iu,
  /loading chunk [\w-]+ failed/iu,
  /loading css chunk [\w-]+ failed/iu,
  /unable to preload css/iu,
  /dynamically imported module/iu,
];

export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (name === "ChunkLoadError") return true;
  return typeof message === "string" && CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}
