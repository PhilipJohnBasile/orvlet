// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Internal helpers for the lookaside SQLite adapter. They are split from the store so each file
 * stays small and the SQL/schema description is reviewable on its own.
 */
import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { normalizeLookasideTokens, type LookasideNGramRow } from "../engine-lookaside.js";

export const LOOKASIDE_SCHEMA_VERSION = 1;
export const LOOKASIDE_DIRECTORY_NAME = ".orvlet";
export const LOOKASIDE_DATABASE_FILE = "lookaside.sqlite";
export const MINIMUM_MAX_BYTES = 64 * 1024;

export const LOOKASIDE_SCHEMA = `
CREATE TABLE IF NOT EXISTS lookaside_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snippets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  language TEXT NOT NULL,
  text TEXT NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS snippets_last_used ON snippets(last_used);
CREATE TABLE IF NOT EXISTS ngrams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hash TEXT NOT NULL,
  tokens TEXT NOT NULL,
  next_tokens TEXT NOT NULL,
  language TEXT NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used INTEGER NOT NULL,
  UNIQUE(hash, tokens, next_tokens, language)
);
CREATE INDEX IF NOT EXISTS ngrams_hash ON ngrams(hash);
CREATE INDEX IF NOT EXISTS ngrams_last_used ON ngrams(last_used);
`;

export type LookasideUnavailableReason =
  | "disabled"
  | "corrupt"
  | "workspace_mismatch"
  | "tokenizer_mismatch"
  | "schema_mismatch"
  | "unavailable"
  | "closed";

export class LookasideUnavailableError extends Error {
  constructor(readonly reason: LookasideUnavailableReason) {
    super(reason);
  }
}

export function normalizeLookasideLanguage(value: unknown): string {
  if (typeof value !== "string") return "plain";
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9+#._-]/gu, "").slice(0, 32);
  return normalized || "plain";
}

export function clampLookasideInteger(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

export function readLookasideCount(db: DatabaseSync, table: "snippets" | "ngrams"): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count?: number } | undefined;
  return Number(row?.count ?? 0);
}

export function readLookasideMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM lookaside_meta WHERE key = ?").get(key) as { value?: string } | undefined;
  return row?.value;
}

function parseTokenArray(value: unknown): number[] | null {
  if (typeof value !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return normalizeLookasideTokens(parsed as number[]);
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Trim rows to the caps, then vacuum until the database file fits the byte cap. Called after a
 * committed write; it never runs inside the write transaction.
 */
export function enforceLookasideBounds(
  db: DatabaseSync,
  path: string,
  limits: { maxBytes: number; maxNgrams: number; maxSnippets: number },
): void {
  const trimNgrams = db.prepare(
    "DELETE FROM ngrams WHERE id IN (SELECT id FROM ngrams ORDER BY uses ASC, last_used ASC, id ASC LIMIT ?)",
  );
  const trimSnippets = db.prepare(
    "DELETE FROM snippets WHERE id IN (SELECT id FROM snippets ORDER BY uses ASC, last_used ASC, id ASC LIMIT ?)",
  );
  const ngramCount = readLookasideCount(db, "ngrams");
  if (ngramCount > limits.maxNgrams) trimNgrams.run(ngramCount - limits.maxNgrams);
  const snippetCount = readLookasideCount(db, "snippets");
  if (snippetCount > limits.maxSnippets) trimSnippets.run(snippetCount - limits.maxSnippets);

  let bytes = fileBytes(path);
  for (let attempt = 0; attempt < 8 && bytes > limits.maxBytes; attempt += 1) {
    const snippets = readLookasideCount(db, "snippets");
    if (snippets > 0) {
      trimSnippets.run(Math.max(1, Math.ceil(snippets / 4)));
    } else {
      const ngrams = readLookasideCount(db, "ngrams");
      if (ngrams === 0) break;
      trimNgrams.run(Math.max(1, Math.ceil(ngrams / 4)));
    }
    db.exec("VACUUM");
    bytes = fileBytes(path);
  }
  if (bytes > limits.maxBytes) {
    db.exec("DELETE FROM ngrams");
    db.exec("DELETE FROM snippets");
    db.exec("VACUUM");
  }
}

export function parseLookasideRow(raw: unknown): LookasideNGramRow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as { tokens?: unknown; next_tokens?: unknown; uses?: unknown; last_used?: unknown; language?: unknown };
  const tokens = parseTokenArray(row.tokens);
  const nextTokens = parseTokenArray(row.next_tokens);
  if (!tokens || !nextTokens) return null;
  const uses = Number(row.uses ?? 0);
  const lastUsed = Number(row.last_used ?? 0);
  if (!Number.isFinite(uses) || !Number.isFinite(lastUsed)) return null;
  return {
    tokens,
    nextTokens,
    uses,
    lastUsed,
    language: typeof row.language === "string" ? row.language : "plain",
  };
}
