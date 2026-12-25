// Redundancy-aware selection of recalled memories (specs/agent-memory.md, "Redundancy-aware
// selection"). Pure, training-free and deterministic: maximal marginal relevance over an already
// ranked list. Each next pick maximizes relevance minus a penalty for its largest similarity to the
// memories already picked, so a paraphrase of a chosen memory yields to a distinct one.

import { tokenizeMemoryText, tokenJaccard, type MemoryTokenizer, type RankedMemory } from "./ranking.js";
import { cosineSimilarity } from "./cosine.js";
import type { MemoryRecord } from "./record.js";

/** Weight of relevance against redundancy (1 would be plain ranking). */
export const MEMORY_MMR_LAMBDA = 0.6;
/** Only the best candidates of the ranking are considered, which bounds the pairwise work. */
export const MEMORY_MMR_POOL = 40;

function memoryTerms(record: MemoryRecord, tokenize: MemoryTokenizer): string[] {
  return tokenize(`${record.name.replace(/[-_]+/gu, " ")} ${record.description} ${record.body}`);
}

/**
 * Picks up to `limit` entries of `ranked` (best first). The first pick is the top of the ranking;
 * ties keep the ranking order. Similarity is the cosine of the memories' cached embeddings when both
 * have one, otherwise the overlap (Jaccard) of their word sets.
 */
export function diversifyRankedMemories<T extends RankedMemory>(input: {
  ranked: readonly T[];
  limit: number;
  vectors?: ReadonlyMap<string, readonly number[]> | null;
  tokenize?: MemoryTokenizer;
  lambda?: number;
}): T[] {
  const limit = Math.max(0, input.limit);
  const lambda = input.lambda ?? MEMORY_MMR_LAMBDA;
  const tokenize = input.tokenize ?? tokenizeMemoryText;
  const pool = input.ranked.slice(0, Math.max(limit, MEMORY_MMR_POOL));
  if (pool.length <= 1 || limit <= 1) return pool.slice(0, limit);
  const top = pool[0]!.score;
  const relevance = (entry: T) => (top > 0 ? entry.score / top : 1);
  const terms = new Map<string, string[]>();
  const termsOf = (record: MemoryRecord) => {
    let found = terms.get(record.name);
    if (!found) terms.set(record.name, (found = memoryTerms(record, tokenize)));
    return found;
  };
  const similarity = (left: T, right: T): number => {
    const a = input.vectors?.get(left.record.name);
    const b = input.vectors?.get(right.record.name);
    if (a && b) return Math.max(0, cosineSimilarity(a, b));
    return tokenJaccard(termsOf(left.record), termsOf(right.record));
  };
  const picked: T[] = [pool[0]!];
  const remaining = pool.slice(1);
  const redundancy = remaining.map(() => 0);
  const first = pool[0]!;
  remaining.forEach((entry, index) => (redundancy[index] = similarity(entry, first)));
  while (picked.length < limit && remaining.length > 0) {
    let best = 0;
    let bestValue = -Infinity;
    for (let index = 0; index < remaining.length; index += 1) {
      const value = lambda * relevance(remaining[index]!) - (1 - lambda) * redundancy[index]!;
      if (value > bestValue + 1e-12) {
        best = index;
        bestValue = value;
      }
    }
    const chosen = remaining.splice(best, 1)[0]!;
    redundancy.splice(best, 1);
    picked.push(chosen);
    remaining.forEach((entry, index) => (redundancy[index] = Math.max(redundancy[index]!, similarity(entry, chosen))));
  }
  return picked;
}
