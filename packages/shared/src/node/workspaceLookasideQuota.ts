// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { readdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LOOKASIDE_DEFAULT_MAX_BYTES, LOOKASIDE_DEFAULT_MAX_NGRAMS } from "../engine-lookaside.js";

/** Worker-only quota projection. Retained partitions share the original workspace budget. */
export function workspaceLookasideQuota(directory: string, currentPath: string): { maxBytes: number; maxNgrams: number } | undefined {
  let bytes = 0; let ngrams = 0;
  const files = readdirSync(directory).filter((name) => name === "lookaside.sqlite" || /^lookaside-[a-f0-9]{64}\.sqlite$/u.test(name));
  if (files.length >= 32 && !files.includes(basename(currentPath))) return undefined;
  for (const name of files) {
    if (name === basename(currentPath)) continue;
    const path = join(directory, name);
    bytes += statSync(path).size;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare("SELECT COUNT(*) AS count FROM ngrams").get() as { count: number };
      ngrams += Number(row.count);
    } finally { db.close(); }
  }
  const maxBytes = LOOKASIDE_DEFAULT_MAX_BYTES - bytes;
  const maxNgrams = LOOKASIDE_DEFAULT_MAX_NGRAMS - ngrams;
  return maxBytes >= 64 * 1024 && maxNgrams > 0 ? { maxBytes, maxNgrams } : undefined;
}
