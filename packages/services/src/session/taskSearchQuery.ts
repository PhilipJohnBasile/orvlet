// Query building for the task index full-text search (specs/session-search.md).
// Pure functions: no database access, so the matching rules are testable on their own.

/** At most this many words of a query are used. */
export const TASK_SEARCH_MAX_WORDS = 16;

/** bm25 weights for (title, searchable_text): a title hit counts five times a text hit. */
export const TASK_SEARCH_BM25_WEIGHTS = "5.0, 1.0";

const WORD_PATTERN = /[\p{L}\p{N}]+/gu;

/** The words of a query: runs of Unicode letters and digits, deduplicated case-insensitively. */
export function extractTaskSearchWords(query: string): string[] {
  const words: string[] = [];
  const seen = new Set<string>();
  for (const match of query.matchAll(WORD_PATTERN)) {
    const word = match[0];
    const key = word.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(word);
    if (words.length >= TASK_SEARCH_MAX_WORDS) break;
  }
  return words;
}

/**
 * FTS5 MATCH expression for a query: every word as a quoted prefix term, all required.
 * Quoting keeps user text from being read as FTS5 syntax (AND, NEAR, column filters, `*`, `^`).
 * Returns null when the query has no words; the caller then uses the substring fallback.
 */
export function buildTaskSearchMatchExpression(query: string): string | null {
  const words = extractTaskSearchWords(query);
  if (words.length === 0) return null;
  return words.map((word) => `"${word.replaceAll('"', '""')}"*`).join(" ");
}
