// Session search over encrypted task rows (specs/encrypted-storage.md, "Search and indexing"). The
// FTS index holds no text in encrypted mode, so the rows of the requested scope are decrypted in
// memory and matched with the same rules as the full-text search: every word of the query must be a
// prefix of a word in the title or the text (case and diacritics ignored); a title match counts five
// times a text match; ties keep the caller's order (updated_at). Decrypted text is never stored.
import { extractTaskSearchWords } from "#src/session/taskSearchQuery.js";

const TITLE_WEIGHT = 5;
const WORD_PATTERN = /[\p{L}\p{N}]+/gu;

function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}+/gu, "").toLocaleLowerCase();
}

/** Counts words of `text` that start with `prefix` (both folded). */
function prefixHits(words: readonly string[], prefix: string): number {
  let hits = 0;
  for (const word of words) if (word.startsWith(prefix)) hits += 1;
  return hits;
}

export function searchDecryptedTaskRows<Row extends { title: string; searchable_text: string }>(
  candidates: readonly Row[],
  search: string,
  limit: number | null,
  read: { title: (row: Row) => string; text: (row: Row) => string },
): { match: "fulltext" | "substring"; selection: { rows: Row[]; total: number } } {
  const queryWords = extractTaskSearchWords(search).map(fold);
  const scored: { row: Row; score: number; index: number }[] = [];
  const substring = fold(search.trim());
  let match: "fulltext" | "substring" = "fulltext";
  if (queryWords.length > 0) {
    candidates.forEach((row, index) => {
      const titleWords = fold(read.title(row)).match(WORD_PATTERN) ?? [];
      const textWords = fold(read.text(row)).match(WORD_PATTERN) ?? [];
      let score = 0;
      for (const word of queryWords) {
        const hits = TITLE_WEIGHT * prefixHits(titleWords, word) + prefixHits(textWords, word);
        if (hits === 0) return;
        score += hits;
      }
      scored.push({ row, score, index });
    });
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
  }
  if (scored.length === 0 && substring) {
    // Same fallback as the database path: a case-insensitive substring of title or text.
    match = "substring";
    candidates.forEach((row, index) => {
      if (fold(read.title(row)).includes(substring) || fold(read.text(row)).includes(substring)) {
        scored.push({ row, score: 0, index });
      }
    });
  }
  const opened = scored.map(({ row }) => ({
    ...row,
    // Snippets are built from the decrypted text; the copy lives only for this response.
    title: read.title(row),
    searchable_text: read.text(row),
  }));
  return {
    match,
    selection: { rows: limit === null ? opened : opened.slice(0, limit), total: opened.length },
  };
}
