// Meaning-based ranking of deferred tools (specs/hybrid-tool-search.md): a local BM25 index over
// tool names and descriptions fused with cosine similarity of on-device sentence embeddings by
// reciprocal rank. Pure apart from the injected `embed`; no hosted ranker. When the encoder is
// missing or fails, callers keep the word matching of `searchDeferredTools` unchanged.
//
// Written from the documented behavior of hybrid lexical + embedding retrieval (BM25 as published
// by Robertson and Zaragoza; reciprocal rank fusion as published by Cormack et al.). No code of any
// other project was copied.

import { createHash } from "node:crypto";
import type { KnowledgeEmbedPurpose, KnowledgeEmbedResult, ModelToolContract } from "@orvlet/contracts";
import { toolNameWords } from "./deferred-tools.js";

export type ToolEmbed = (texts: readonly string[], purpose: KnowledgeEmbedPurpose) => Promise<KnowledgeEmbedResult>;

const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** Name words count this many times in a tool's lexical document (a name says more than prose). */
const NAME_REPEAT = 3;
const RRF_K = 60;
/** A similarity below this is noise for sentence encoders and never enters the semantic ranking. */
export const TOOL_SEMANTIC_FLOOR = 0.25;
/** A result must reach this share of the best fused score; fewer needless loads. */
export const TOOL_FUSED_CUTOFF = 0.45;
const EMBED_BATCH = 32;
const EMBED_TEXT_MAX_CHARS = 1_000;
/** Tool documents one search may encode; the rest are encoded by later searches. */
export const TOOL_ENCODE_MAX_PER_SEARCH = 160;

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "from", "by", "is", "are", "be",
  "it", "its", "this", "that", "my", "me", "i", "you", "your", "please", "can", "could", "would", "should",
  "do", "does", "how", "what", "which", "all", "any", "some", "about", "into", "as", "at", "up", "so",
  "need", "want", "like", "just", "now", "using", "use", "tool", "tools", "get", "make",
]);

/** Plural and simple inflection folding, enough for matching "events" with "event". */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 3 && word.endsWith("es") && /(s|x|ch|sh)es$/u.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(stem);
}

function nameTerms(name: string): string[] {
  return toolNameWords(name.replace(/:/gu, "_"))
    .filter((word) => word !== "mcp" && word !== "ext")
    .map(stem);
}

function documentTerms(tool: ModelToolContract): string[] {
  const name = nameTerms(tool.name);
  const terms: string[] = [];
  for (let repeat = 0; repeat < NAME_REPEAT; repeat += 1) terms.push(...name);
  terms.push(...words(tool.description ?? "").filter((word) => !STOP_WORDS.has(word)));
  return terms;
}

function queryTerms(query: string): string[] {
  return [...new Set(words(query).filter((word) => word.length > 1 && !STOP_WORDS.has(word)))];
}

export interface Bm25Hit {
  readonly index: number;
  readonly score: number;
}

/** BM25 scores of the tools for the query; only tools with a positive score, best first. */
export function bm25Rank(tools: readonly ModelToolContract[], query: string): Bm25Hit[] {
  const terms = queryTerms(query);
  if (terms.length === 0 || tools.length === 0) return [];
  const docs = tools.map(documentTerms);
  const averageLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const documentFrequency = new Map<string, number>();
  for (const doc of docs) {
    for (const term of new Set(doc)) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  }
  const hits: Bm25Hit[] = [];
  docs.forEach((doc, index) => {
    const counts = new Map<string, number>();
    for (const term of doc) counts.set(term, (counts.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of terms) {
      const frequency = counts.get(term);
      if (!frequency) continue;
      const containing = documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (docs.length - containing + 0.5) / (containing + 0.5));
      score += (idf * frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * (1 - BM25_B + (BM25_B * doc.length) / averageLength));
    }
    if (score > 0) hits.push({ index, score });
  });
  return hits.sort((left, right) => right.score - left.score || left.index - right.index);
}

export function toolEmbeddingText(tool: ModelToolContract): string {
  const name = nameTerms(tool.name).join(" ");
  return `${name}: ${(tool.description ?? "").replace(/\s+/gu, " ").trim()}`.slice(0, EMBED_TEXT_MAX_CHARS);
}

function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index]! * right[index]!;
    leftNorm += left[index]! * left[index]!;
    rightNorm += right[index]! * right[index]!;
  }
  return leftNorm === 0 || rightNorm === 0 ? 0 : dot / Math.sqrt(leftNorm * rightNorm);
}

/** Vectors of tool documents by text hash, valid for one encoder identity. In memory only. */
export class ToolVectorCache {
  private identity: string | null = null;
  private readonly vectors = new Map<string, number[]>();

  static hash(text: string): string {
    return createHash("sha256").update(text).digest("hex");
  }

  get size(): number {
    return this.vectors.size;
  }

  /** Switching identity drops every vector: vectors of two encoders are never compared. */
  bind(identity: string): void {
    if (this.identity !== identity) {
      this.identity = identity;
      this.vectors.clear();
    }
  }

  get(hash: string): number[] | undefined {
    return this.vectors.get(hash);
  }

  set(hash: string, vector: number[]): void {
    this.vectors.set(hash, vector);
  }
}



export interface HybridToolRanking {
  
  /** Candidates best first, already cut at TOOL_FUSED_CUTOFF of the best fused score. */
  readonly ranked: ReadonlyArray<{ tool: ModelToolContract; fused: number; similarity?: number; bm25: number }>;
}

/**
 * BM25 ranking fused with embedding similarity. Returns null when the encoder is unavailable or
 * fails for the query, so the caller falls back to the word matching it had before.
 * Tools whose vector is not cached yet (past the per-search encode budget) rank by BM25 only.
 */
export async function rankToolsHybrid(input: {
  tools: readonly ModelToolContract[];
  query: string;
  embed: ToolEmbed;
  cache: ToolVectorCache;
  maxEncode?: number;
}): Promise<HybridToolRanking | null> {
  const query = input.query.trim();
  if (!query || input.tools.length === 0) return null;
  const queryResult = await input.embed([query.slice(0, EMBED_TEXT_MAX_CHARS)], "query");
  if (!queryResult.ok || !queryResult.vectors[0]) return null;
  input.cache.bind(queryResult.identity);
  const queryVector = queryResult.vectors[0];

  const docs = input.tools.map((tool) => {
    const text = toolEmbeddingText(tool);
    return { text, hash: ToolVectorCache.hash(text) };
  });
  const missing: Array<{ text: string; hash: string }> = [];
  const seen = new Set<string>();
  for (const doc of docs) {
    if (input.cache.get(doc.hash) || seen.has(doc.hash)) continue;
    seen.add(doc.hash);
    missing.push(doc);
  }
  const budget = Math.max(0, input.maxEncode ?? TOOL_ENCODE_MAX_PER_SEARCH);
  const toEncode = missing.slice(0, budget);
  for (let offset = 0; offset < toEncode.length; offset += EMBED_BATCH) {
    const batch = toEncode.slice(offset, offset + EMBED_BATCH);
    const result = await input.embed(batch.map((item) => item.text), "document");
    if (!result.ok || result.identity !== queryResult.identity || result.vectors.length !== batch.length) break;
    batch.forEach((item, index) => input.cache.set(item.hash, result.vectors[index]!));
  }

  const similarity = new Map<number, number>();
  docs.forEach((doc, index) => {
    const vector = input.cache.get(doc.hash);
    if (vector) similarity.set(index, cosine(queryVector, vector));
  });
  const lexical = bm25Rank(input.tools, query);
  const lexicalRank = new Map(lexical.map((hit, position) => [hit.index, position + 1]));
  const lexicalScore = new Map(lexical.map((hit) => [hit.index, hit.score]));
  const semantic = [...similarity.entries()]
    .filter(([, value]) => value >= TOOL_SEMANTIC_FLOOR)
    .sort((left, right) => right[1] - left[1] || left[0] - right[0]);
  const semanticRank = new Map(semantic.map(([index], position) => [index, position + 1]));

  const fused: Array<{ index: number; fused: number }> = [];
  for (let index = 0; index < input.tools.length; index += 1) {
    const lexicalPosition = lexicalRank.get(index);
    const semanticPosition = semanticRank.get(index);
    if (lexicalPosition === undefined && semanticPosition === undefined) continue;
    fused.push({
      index,
      fused:
        (lexicalPosition === undefined ? 0 : 1 / (RRF_K + lexicalPosition)) +
        (semanticPosition === undefined ? 0 : 1 / (RRF_K + semanticPosition)),
    });
  }
  fused.sort((left, right) => right.fused - left.fused || left.index - right.index);
  const best = fused[0]?.fused ?? 0;
  const ranked = fused
    .filter((entry) => entry.fused >= best * TOOL_FUSED_CUTOFF)
    .map((entry) => {
      const sim = similarity.get(entry.index);
      return {
        tool: input.tools[entry.index]!,
        fused: entry.fused,
        ...(sim === undefined ? {} : { similarity: sim }),
        bm25: lexicalScore.get(entry.index) ?? 0,
      };
    });
  return { ranked };
}
