// Duplicate and contamination findings for dataset preparation (row 2799, specs/dataset-preparation.md "Duplicates and
// contamination"). Pure: no I/O. Findings only list rows; nothing is removed, and the originals are never touched.

export interface DuplicateFinding { rowId: string; of: string; kind: "exact" | "near"; similarity: number }
export interface ContaminationFinding { rowId: string; overlap: number; sample: string }
export interface DuplicateInput { rowId: string; text: string }

const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const words = (value: string) => normalize(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function hash32(value: string, seed: number): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < value.length; i++) { h ^= value.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  h ^= h >>> 15; h = Math.imul(h, 0x85ebca6b) >>> 0; h ^= h >>> 13;
  return h >>> 0;
}

/** Word n-gram strings of a text; a text shorter than n words is its own single gram. */
export function wordShingles(text: string, n: number): string[] {
  const w = words(text);
  if (w.length === 0) return [];
  if (w.length <= n) return [w.join(" ")];
  const grams = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) grams.add(w.slice(i, i + n).join(" "));
  return [...grams];
}

const BANDS = 16, ROWS = 4, PERMS = BANDS * ROWS;

function minhash(grams: readonly string[]): number[] {
  const signature = Array.from({ length: PERMS }, () => 0xffffffff);
  for (const gram of grams) for (let p = 0; p < PERMS; p++) { const h = hash32(gram, p * 0x9e3779b1); if (h < signature[p]!) signature[p] = h; }
  return signature;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) if (large.has(item)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 1 : inter / union;
}

/**
 * Exact duplicates (same normalized full text) and, with `nearThreshold`, near-duplicates (word 5-gram Jaccard at or
 * above it, found with MinHash bands and then verified exactly). The first row of a group is kept; later rows are flagged.
 */
export function findDuplicateRows(rows: readonly DuplicateInput[], options: { nearThreshold?: number } = {}): DuplicateFinding[] {
  const findings: DuplicateFinding[] = [];
  const firstByText = new Map<string, string>();
  const flagged = new Set<string>();
  const candidates: Array<{ rowId: string; grams: Set<string> }> = [];
  for (const row of rows) {
    const key = normalize(row.text);
    const first = firstByText.get(key);
    if (first !== undefined) { findings.push({ rowId: row.rowId, of: first, kind: "exact", similarity: 1 }); flagged.add(row.rowId); continue; }
    firstByText.set(key, row.rowId);
    candidates.push({ rowId: row.rowId, grams: new Set(wordShingles(row.text, 5)) });
  }
  const threshold = options.nearThreshold;
  if (threshold === undefined) return findings;
  const buckets = new Map<string, number[]>();
  const kept: typeof candidates = [];
  for (const candidate of candidates) {
    if (candidate.grams.size === 0) continue;
    const signature = minhash([...candidate.grams]);
    let match: { of: string; similarity: number } | undefined;
    const tried = new Set<number>();
    const keys: string[] = [];
    for (let b = 0; b < BANDS; b++) {
      const key = `${b}:${signature.slice(b * ROWS, b * ROWS + ROWS).join(",")}`;
      keys.push(key);
      for (const index of buckets.get(key) ?? []) {
        if (tried.has(index)) continue;
        tried.add(index);
        const similarity = jaccard(candidate.grams, kept[index]!.grams);
        if (similarity >= threshold && (!match || similarity > match.similarity)) match = { of: kept[index]!.rowId, similarity };
      }
    }
    if (match) { findings.push({ rowId: candidate.rowId, of: match.of, kind: "near", similarity: Math.round(match.similarity * 1000) / 1000 }); continue; }
    const index = kept.push(candidate) - 1;
    for (const key of keys) { const list = buckets.get(key) ?? []; list.push(index); buckets.set(key, list); }
  }
  return findings;
}

export const CONTAMINATION_NGRAM = 8;

/**
 * Rows whose word 8-grams largely appear in the given benchmark or held-out texts. A row is flagged when at least
 * `minOverlap` of its 8-grams (default 0.5) are found; rows shorter than 8 words are compared as a whole.
 */
export function findContaminatedRows(
  rows: readonly DuplicateInput[],
  referenceTexts: readonly string[],
  options: { minOverlap?: number } = {},
): ContaminationFinding[] {
  const minOverlap = options.minOverlap ?? 0.5;
  const reference = new Set<string>();
  for (const text of referenceTexts) for (const gram of wordShingles(text, CONTAMINATION_NGRAM)) reference.add(gram);
  if (reference.size === 0) return [];
  const findings: ContaminationFinding[] = [];
  for (const row of rows) {
    const grams = wordShingles(row.text, CONTAMINATION_NGRAM);
    if (grams.length === 0) continue;
    const hits = grams.filter((gram) => reference.has(gram));
    const overlap = hits.length / grams.length;
    if (hits.length > 0 && overlap >= minOverlap) findings.push({ rowId: row.rowId, overlap: Math.round(overlap * 1000) / 1000, sample: hits[0]!.slice(0, 120) });
  }
  return findings;
}

/** The text of a mapped training row, for duplicate and contamination checks. */
export function trainingRowText(value: Record<string, unknown>): string {
  if (Array.isArray(value.messages)) return value.messages.map((message) => (typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? ""))).join("\n");
  return ["text", "prompt", "completion", "chosen", "rejected"].map((key) => (typeof value[key] === "string" ? value[key] : "")).filter(Boolean).join("\n");
}
