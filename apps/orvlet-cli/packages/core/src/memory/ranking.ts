// Memory recall ranking (specs/agent-memory.md, "Ranking"). Pure and deterministic: BM25 over the
// name, description and body, multiplied by the memory's strength (salience, layer and, for
// episodic memories, decay since it was last updated or recalled).

import type { MemoryLayer, MemoryRecord } from "./record.js";

export interface MemoryUsage {
  recallCount: number;
  lastRecalledAt: number;
}

export interface RankedMemory {
  record: MemoryRecord;
  score: number;
  lexical: number;
  strength: number;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const EPISODIC_HALF_LIFE_DAYS = 30;
const DAY_MS = 86_400_000;
const DESCRIPTION_WEIGHT = 2;

const LAYER_BOOST: Readonly<Record<MemoryLayer, number>> = {
  pinned: 1.3,
  identity: 1.2,
  episodic: 1,
  semantic: 1,
};

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have", "in", "is", "it",
  "its", "of", "on", "or", "that", "the", "this", "to", "was", "were", "will", "with", "we", "you",
  "i", "our", "your", "what", "when", "how", "do", "does", "did", "about",
]);

/** Lowercased word tokens (Unicode letters and digits), stop words removed. */
export function tokenizeMemoryText(text: string): string[] {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return tokens.filter((token) => !STOP_WORDS.has(token));
}

/** Decay factor of a memory at `nowMs`: 1 unless it is episodic. */
export function memoryDecay(record: MemoryRecord, usage: MemoryUsage | undefined, nowMs: number): number {
  if (record.layer !== "episodic") return 1;
  const reference = Math.max(record.updatedAtMs, usage?.lastRecalledAt ?? 0);
  const ageDays = Math.max(0, (nowMs - reference) / DAY_MS);
  return 0.5 ** (ageDays / EPISODIC_HALF_LIFE_DAYS);
}

export function memoryStrength(record: MemoryRecord, usage: MemoryUsage | undefined, nowMs: number): number {
  return record.salience * memoryDecay(record, usage, nowMs) * LAYER_BOOST[record.layer];
}

/** Turns text into ranking tokens; `tokenizeMemoryText` unless a caller normalizes further. */
export type MemoryTokenizer = (text: string) => string[];

function documentTokens(record: MemoryRecord, tokenize: MemoryTokenizer): string[] {
  const name = tokenize(record.name.replace(/[-_]+/gu, " "));
  const description = tokenize(record.description);
  const weighted: string[] = [...name];
  for (let index = 0; index < DESCRIPTION_WEIGHT; index += 1) weighted.push(...description);
  weighted.push(...tokenize(record.body));
  return weighted;
}

/**
 * Ranks memories for a query. An empty query returns every memory by strength; otherwise only
 * memories that contain at least one query word, best first. `tokenize` applies to the query and
 * the memories alike (automatic recall normalizes inflections, specs/memory-auto-recall.md).
 */
export function rankMemories(input: {
  records: readonly MemoryRecord[];
  query: string;
  usage: Readonly<Record<string, MemoryUsage>>;
  nowMs: number;
  limit: number;
  tokenize?: MemoryTokenizer;
}): RankedMemory[] {
  const tokenize = input.tokenize ?? tokenizeMemoryText;
  const queryTokens = [...new Set(tokenize(input.query))];
  const documents = input.records.map((record) => ({ record, tokens: documentTokens(record, tokenize) }));
  const averageLength =
    documents.reduce((sum, document) => sum + document.tokens.length, 0) / Math.max(1, documents.length);
  const documentFrequency = new Map<string, number>();
  for (const document of documents) {
    for (const token of new Set(document.tokens)) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const total = documents.length;
  const ranked: RankedMemory[] = [];
  for (const document of documents) {
    const strength = memoryStrength(document.record, input.usage[document.record.name], input.nowMs);
    let lexical = 0;
    if (queryTokens.length > 0) {
      const frequencies = new Map<string, number>();
      for (const token of document.tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
      for (const token of queryTokens) {
        const frequency = frequencies.get(token) ?? 0;
        if (frequency === 0) continue;
        const containing = documentFrequency.get(token) ?? 0;
        const idf = Math.log(1 + (total - containing + 0.5) / (containing + 0.5));
        const lengthNorm = 1 - BM25_B + BM25_B * (document.tokens.length / Math.max(1, averageLength));
        lexical += idf * ((frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * lengthNorm));
      }
      if (lexical === 0) continue;
    }
    const score = queryTokens.length > 0 ? lexical * (0.5 + strength) : strength;
    ranked.push({ record: document.record, score, lexical, strength });
  }
  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      right.record.updatedAtMs - left.record.updatedAtMs ||
      left.record.name.localeCompare(right.record.name, "en"),
  );
  return ranked.slice(0, Math.max(0, input.limit));
}

/** Jaccard similarity of two token sets. */
export function tokenJaccard(left: readonly string[], right: readonly string[]): number {
  const a = new Set(left);
  const b = new Set(right);
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}
