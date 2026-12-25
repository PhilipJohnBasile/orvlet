// Keyword and vector ranking for knowledge collections (specs/knowledge-collections.md,
// "Keyword search (BM25)" and "Hybrid ranking"). Pure functions; no I/O.

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const RRF_K = 60;

const QUERY_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from", "how",
  "i", "in", "is", "it", "me", "my", "of", "on", "or", "our", "should", "that", "the", "this",
  "to", "was", "we", "what", "when", "where", "which", "who", "why", "with", "you", "your",
]);

const WORD = /[\p{L}\p{N}]+/gu;
const LOWER_UPPER = /([\p{Ll}\p{N}])(\p{Lu})/gu;
const ACRONYM = /(\p{Lu})(\p{Lu}\p{Ll})/gu;

/**
 * Lower-cased words of `text` (NFKC). Identifiers are also split at camelCase and acronym
 * boundaries, so `parseHTTPResponse` yields `parsehttpresponse`, `parse`, `http` and `response`.
 */
export function tokenizeKnowledgeText(text: string): string[] {
  const tokens: string[] = [];
  for (const word of text.normalize("NFKC").match(WORD) ?? []) {
    const lower = word.toLowerCase();
    tokens.push(lower);
    const parts = word.replace(LOWER_UPPER, "$1 $2").replace(ACRONYM, "$1 $2").split(" ");
    if (parts.length > 1) for (const part of parts) tokens.push(part.toLowerCase());
  }
  return tokens;
}

/** Distinct query terms without stop words and one-letter words (digits are kept). */
export function knowledgeQueryTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const token of tokenizeKnowledgeText(query)) {
    if (QUERY_STOP_WORDS.has(token)) continue;
    if (token.length < 2 && !/^\p{N}$/u.test(token)) continue;
    terms.add(token);
  }
  return [...terms];
}

export interface Bm25Document {
  termFrequencies: ReadonlyMap<string, number>;
  length: number;
}

export function toBm25Document(text: string): Bm25Document {
  const termFrequencies = new Map<string, number>();
  const tokens = tokenizeKnowledgeText(text);
  for (const token of tokens) termFrequencies.set(token, (termFrequencies.get(token) ?? 0) + 1);
  return { termFrequencies, length: tokens.length };
}

/**
 * Okapi BM25 scores of every document for the query terms. The statistics cover exactly the
 * documents passed in, so scores are comparable across the collections of one search.
 */
export function bm25Scores(terms: readonly string[], documents: readonly Bm25Document[]): number[] {
  const count = documents.length;
  if (count === 0 || terms.length === 0) return documents.map(() => 0);
  const totalLength = documents.reduce((total, document) => total + document.length, 0);
  const averageLength = totalLength > 0 ? totalLength / count : 1;
  const idf = new Map<string, number>();
  for (const term of terms) {
    let frequency = 0;
    for (const document of documents) if (document.termFrequencies.has(term)) frequency += 1;
    if (frequency > 0) idf.set(term, Math.log(1 + (count - frequency + 0.5) / (frequency + 0.5)));
  }
  return documents.map((document) => {
    let score = 0;
    const lengthNorm = BM25_K1 * (1 - BM25_B + (BM25_B * document.length) / averageLength);
    for (const [term, weight] of idf) {
      const tf = document.termFrequencies.get(term);
      if (!tf) continue;
      score += (weight * tf * (BM25_K1 + 1)) / (tf + lengthNorm);
    }
    return score;
  });
}

/** The reference cosine loop; the native client (nativeCosine.ts) must agree with it within 1e-5. */
export function cosineSimilarity(left: ArrayLike<number>, right: ArrayLike<number>): number {
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index]! * right[index]!;
    leftNorm += left[index]! * left[index]!;
    rightNorm += right[index]! * right[index]!;
  }
  const denominator = Math.sqrt(leftNorm) * Math.sqrt(rightNorm);
  return denominator > 0 && Number.isFinite(dot) ? dot / denominator : 0;
}

/** 1-based ranks (ties share the better rank) of the positive scores; 0 means "not ranked". */
function ranksOf(scores: readonly number[]): number[] {
  const order = scores
    .map((score, index) => ({ score, index }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index);
  const ranks = scores.map(() => 0);
  let previous: number | undefined;
  let rank = 0;
  order.forEach((entry, position) => {
    if (entry.score !== previous) rank = position + 1;
    previous = entry.score;
    ranks[entry.index] = rank;
  });
  return ranks;
}

/** Reciprocal-rank fusion of keyword and vector scores (`1 / (60 + rank)` each). */
export function fuseReciprocalRanks(keyword: readonly number[], vector: readonly number[]): number[] {
  const keywordRanks = ranksOf(keyword);
  const vectorRanks = ranksOf(vector);
  return keyword.map((_, index) => {
    const fromKeyword = keywordRanks[index]! > 0 ? 1 / (RRF_K + keywordRanks[index]!) : 0;
    const fromVector = vectorRanks[index]! > 0 ? 1 / (RRF_K + vectorRanks[index]!) : 0;
    return fromKeyword + fromVector;
  });
}

/** How many of the query terms appear in `text` (name and description matching). */
export function sharedTermCount(terms: readonly string[], text: string): number {
  if (terms.length === 0) return 0;
  const words = new Set(tokenizeKnowledgeText(text));
  return terms.reduce((count, term) => count + (words.has(term) ? 1 : 0), 0);
}
