// MemoryRecall by meaning (specs/agent-memory.md, "Hybrid ranking with embeddings"): memories are
// encoded once by the Host's knowledge encoder (on this Mac only), cached in `.memory-vectors.json`
// by encoder identity and text hash, and fused with the keyword ranking by reciprocal rank.
// Automatic recall (specs/memory-auto-recall.md) also asks for the encoder's baseline: the median
// similarity between the query and fixed unrelated reference sentences.

import { createHash } from "node:crypto";
import type { FileSystemPort, KnowledgeEmbedPurpose, KnowledgeEmbedResult } from "@orvlet/contracts";
import { memoryStrength, rankMemories, type MemoryTokenizer, type MemoryUsage, type RankedMemory } from "./ranking.js";
import type { MemoryRecord } from "./record.js";
import {
  memoriesDeletedSince,
  readMemoryVectorFile,
  updateMemoryVectorFile,
  type MemoryVectorFile,
  type MemoryVectorEntry,
} from "./vector-cache.js";

import { cosineSimilarity } from "./cosine.js";

export { cosineSimilarity };
export { MEMORY_VECTOR_FILE_NAME } from "./vector-cache.js";
export const MEMORY_SEMANTIC_FLOOR = 0.35;
const RRF_K = 60;
const EMBED_BATCH = 32;
const EMBED_MAX_CHARS = 8_000;
/**
 * Memories one recall may encode (newest first). The rest rank by keywords this time and are
 * encoded by later recalls, so a large memory folder never makes one recall slow or costly.
 */
export const MEMORY_ENCODE_MAX_PER_RECALL = 64;

/**
 * Everyday sentences about topics unrelated to software work. Their median similarity to a message
 * is the encoder's baseline for unrelated text (specs/memory-auto-recall.md, "Calibration").
 */
export const AUTO_RECALL_REFERENCE_TEXTS: readonly string[] = [
  "A pinch of salt and two cups of flour go into the bread dough.",
  "Wild geese fly south in long formations every autumn.",
  "The orchestra tuned their violins before the evening concert.",
  "The river winds through green valleys toward the coast.",
  "She planted tomatoes and basil along the sunny garden wall.",
  "The goalkeeper caught the ball just before the final whistle.",
  "Painters mixed blue and yellow pigments to get a soft green.",
  "The old lighthouse guided fishing boats through the foggy harbor.",
];

export type MemoryEmbed = (texts: readonly string[], purpose?: KnowledgeEmbedPurpose) => Promise<KnowledgeEmbedResult>;

export function memoryEmbeddingText(record: MemoryRecord): string {
  return `${record.name.replace(/[-_]+/gu, " ")}\n${record.description}\n${record.body}`.slice(0, EMBED_MAX_CHARS);
}

function textHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const REFERENCE_HASH = textHash(AUTO_RECALL_REFERENCE_TEXTS.join("\n"));

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Fuses the keyword ranking and the similarity ranking of the candidates (a lexical score or a
 * similarity at the floor), then applies strength. Pure.
 */
export function fuseMemoryRanks(input: {
  records: readonly MemoryRecord[];
  query: string;
  similarities: ReadonlyMap<string, number>;
  usage: Readonly<Record<string, MemoryUsage>>;
  nowMs: number;
  limit: number;
  tokenize?: MemoryTokenizer;
}): RankedMemory[] {
  const lexical = rankMemories({
    records: input.records,
    query: input.query,
    usage: input.usage,
    nowMs: input.nowMs,
    limit: input.records.length,
    ...(input.tokenize ? { tokenize: input.tokenize } : {}),
  });
  const lexicalRank = new Map(
    [...lexical].sort((left, right) => right.lexical - left.lexical).map((entry, index) => [entry.record.name, index + 1]),
  );
  const lexicalScore = new Map(lexical.map((entry) => [entry.record.name, entry.lexical]));
  const semantic = input.records
    .map((record) => ({ record, similarity: input.similarities.get(record.name) ?? 0 }))
    .filter((entry) => entry.similarity >= MEMORY_SEMANTIC_FLOOR)
    .sort((left, right) => right.similarity - left.similarity);
  const semanticRank = new Map(semantic.map((entry, index) => [entry.record.name, index + 1]));
  const ranked: RankedMemory[] = [];
  for (const record of input.records) {
    const lexicalPosition = lexicalRank.get(record.name);
    const semanticPosition = semanticRank.get(record.name);
    if (lexicalPosition === undefined && semanticPosition === undefined) continue;
    const fused =
      (lexicalPosition === undefined ? 0 : 1 / (RRF_K + lexicalPosition)) +
      (semanticPosition === undefined ? 0 : 1 / (RRF_K + semanticPosition));
    const strength = memoryStrength(record, input.usage[record.name], input.nowMs);
    ranked.push({ record, score: fused * (0.5 + strength), lexical: lexicalScore.get(record.name) ?? 0, strength });
  }
  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      right.record.updatedAtMs - left.record.updatedAtMs ||
      left.record.name.localeCompare(right.record.name, "en"),
  );
  return ranked.slice(0, Math.max(0, input.limit));
}

interface SimilarityInput {
  fileSystem: FileSystemPort;
  memoryRoot: string;
  records: readonly MemoryRecord[];
  query: string;
  embed: MemoryEmbed;
  maxEncode?: number;
  /** False keeps new vectors in memory only (a read-only profile writes nothing to the folder). */
  persistCache?: boolean;
  /** Also measure the encoder's baseline for this query (automatic recall). */
  calibrate?: boolean;
  /**
   * When the caller listed `records` (default: when this call starts). A memory deleted at or after
   * this moment never gets a vector written, even if this call encoded it.
   */
  listedAtMs?: number;
}

/**
 * Merges this recall's new vectors into the cache as it is now (specs/memory-auto-recall.md,
 * "Concurrent tasks"): never re-adds an entry another writer removed, never adds a vector of a
 * memory deleted since this recall started, and drops only entries this recall saw in the cache
 * whose memory it no longer lists.
 */
async function mergeIntoCache(input: SimilarityInput, merge: {
  identity: string;
  startedAtMs: number;
  seen: ReadonlySet<string>;
  encoded: ReadonlyMap<string, MemoryVectorEntry>;
  reference?: MemoryVectorFile["reference"];
}): Promise<void> {
  const listed = new Set(input.records.map((record) => record.name));
  await updateMemoryVectorFile(input.fileSystem, input.memoryRoot, async (current) => {
    const deleted = await memoriesDeletedSince(input.fileSystem, input.memoryRoot, merge.startedAtMs);
    const base: MemoryVectorFile = current?.identity === merge.identity ? current : { version: 1, identity: merge.identity, entries: {} };
    for (const name of Object.keys(base.entries)) {
      if (merge.seen.has(name) && !listed.has(name)) delete base.entries[name];
    }
    for (const [name, entry] of merge.encoded) if (!deleted.has(name)) base.entries[name] = entry;
    if (merge.reference) base.reference = merge.reference;
    return base;
  });
}

/**
 * Similarity of each memory to the query, encoding what the cache lacks (at most `maxEncode`
 * memories, newest first; the others have no similarity this time), and with `calibrate` the
 * encoder's baseline for this query. Null when the encoder is unavailable (keyword-only recall).
 */
export async function memorySimilarityScores(input: SimilarityInput): Promise<{ similarities: Map<string, number>; vectors: Map<string, readonly number[]>; baseline?: number } | null> {
  const startedAtMs = input.listedAtMs ?? Date.now();
  const queryResult = await input.embed([input.query.slice(0, EMBED_MAX_CHARS)], "query");
  if (!queryResult.ok || !queryResult.vectors[0]) return null;
  const identity = queryResult.identity;
  const queryVector = queryResult.vectors[0];
  const cached = await readMemoryVectorFile(input.fileSystem, input.memoryRoot);
  const entries = cached?.identity === identity ? cached.entries : {};
  const known: Record<string, MemoryVectorEntry> = {};
  const stale: Array<{ name: string; text: string; hash: string; updatedAtMs: number }> = [];
  for (const record of input.records) {
    const text = memoryEmbeddingText(record);
    const hash = textHash(text);
    const entry = entries[record.name];
    if (entry && entry.hash === hash) known[record.name] = entry;
    else stale.push({ name: record.name, text, hash, updatedAtMs: record.updatedAtMs });
  }
  const missing = stale
    .sort((left, right) => right.updatedAtMs - left.updatedAtMs)
    .slice(0, Math.max(0, input.maxEncode ?? MEMORY_ENCODE_MAX_PER_RECALL));
  const cachedReference =
    cached?.identity === identity && cached.reference?.hash === REFERENCE_HASH && cached.reference.vectors.length === AUTO_RECALL_REFERENCE_TEXTS.length
      ? cached.reference.vectors
      : undefined;
  const referencePending = input.calibrate === true && !cachedReference;
  // Documents: the reference sentences (first time for this encoder), then the memories to encode.
  const documents = [
    ...(referencePending ? AUTO_RECALL_REFERENCE_TEXTS.map((text) => ({ name: undefined, text, hash: "" })) : []),
    ...missing,
  ];
  const documentVectors: number[][] = [];
  for (let offset = 0; offset < documents.length; offset += EMBED_BATCH) {
    const batch = documents.slice(offset, offset + EMBED_BATCH);
    const result = await input.embed(batch.map((item) => item.text), "document");
    if (!result.ok || result.identity !== identity || result.vectors.length !== batch.length) return null;
    documentVectors.push(...result.vectors);
  }
  const referenceVectors = referencePending ? documentVectors.slice(0, AUTO_RECALL_REFERENCE_TEXTS.length) : cachedReference;
  const encoded = new Map<string, MemoryVectorEntry>();
  missing.forEach((item, index) => {
    const entry = { hash: item.hash, vector: documentVectors[(referencePending ? AUTO_RECALL_REFERENCE_TEXTS.length : 0) + index]! };
    encoded.set(item.name, entry);
    known[item.name] = entry;
  });
  if (input.persistCache !== false && (encoded.size > 0 || referencePending || (cached !== null && cached.identity !== identity) || hasDroppedEntries(entries, input.records))) {
    await mergeIntoCache(input, {
      identity,
      startedAtMs,
      seen: new Set(Object.keys(entries)),
      encoded,
      ...(referencePending && referenceVectors ? { reference: { hash: REFERENCE_HASH, vectors: referenceVectors } } : {}),
    }).catch(() => undefined);
  }
  const similarities = new Map(Object.entries(known).map(([name, entry]) => [name, cosineSimilarity(queryVector, entry.vector)]));
  const baseline = input.calibrate && referenceVectors ? median(referenceVectors.map((vector) => cosineSimilarity(queryVector, vector))) : undefined;
  const vectors = new Map<string, readonly number[]>(Object.entries(known).map(([name, entry]) => [name, entry.vector]));
  return { similarities, vectors, ...(baseline === undefined ? {} : { baseline }) };
}

function hasDroppedEntries(entries: Readonly<Record<string, unknown>>, records: readonly MemoryRecord[]): boolean {
  const listed = new Set(records.map((record) => record.name));
  return Object.keys(entries).some((name) => !listed.has(name));
}

/** Similarity of each memory to the query (MemoryRecall); null without an encoder on this Mac. */
export async function memorySimilarities(input: SimilarityInput): Promise<Map<string, number> | null> {
  return (await memorySimilarityScores(input))?.similarities ?? null;
}

/**
 * Removes the cached vectors of deleted memories (specs/memory-review-corrections.md, "Permanent
 * deletion with propagation"). A missing or unreadable cache has nothing to remove.
 */
export async function dropMemoryVectors(fileSystem: FileSystemPort, memoryRoot: string, names: readonly string[]): Promise<number> {
  let removed = 0;
  await updateMemoryVectorFile(fileSystem, memoryRoot, (current) => {
    removed = 0;
    if (!current) return null;
    for (const name of names) {
      if (current.entries[name]) {
        delete current.entries[name];
        removed += 1;
      }
    }
    return removed > 0 ? current : null;
  });
  return removed;
}
