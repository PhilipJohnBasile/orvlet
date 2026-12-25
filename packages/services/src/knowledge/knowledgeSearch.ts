// Ranking a search over loaded knowledge indexes (specs/knowledge-collections.md, "Keyword search
// (BM25)", "Hybrid ranking" and "Collection choice"). Pure: the service loads indexes and embeds
// the query; this module decides which chunks come back and in what order.
import {
  KNOWLEDGE_QUERY_MAX_CHARS,
  KNOWLEDGE_RESULT_TEXT_MAX_CHARS,
  KNOWLEDGE_SEARCH_DEFAULT_LIMIT,
  KNOWLEDGE_SEARCH_MAX_LIMIT,
  DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS,
  type KnowledgeRetrievalSettings,
  type KnowledgeSearchMethod,
  type KnowledgeSearchResponse,
  type KnowledgeSearchResult,
} from "@orvlet/shared";
import { basename } from "node:path";
import {
  bm25Scores,
  cosineSimilarity,
  fuseReciprocalRanks,
  knowledgeQueryTerms,
  sharedTermCount,
  toBm25Document,
  tokenizeKnowledgeText,
  type Bm25Document,
} from "./knowledgeRanking.js";
import type { KnowledgeEmbeddingProvider } from "./knowledgeEmbeddings.js";
import { KnowledgeRequestError } from "./knowledgeModel.js";
import { nativeCosine } from "./nativeCosine.js";
import { decodeVector, type StoredKnowledgeChunk, type StoredKnowledgeIndex } from "./knowledgeStore.js";

/** Score multiplier for chunks of collections whose name or description share words with the query. */
export const KNOWLEDGE_COLLECTION_MATCH_BOOST = 1.25;

export interface KnowledgeSearchEntry {
  path: string;
  evidence?: KnowledgeSearchResult["evidence"];
  /** Source kind and date shown with the passage (specs/knowledge-mac-sources.md). */
  source?: KnowledgeSearchResult["source"];
  chunk: StoredKnowledgeChunk;
  document: Bm25Document;
  vector?: Float32Array;
}

export interface LoadedKnowledgeCollection {
  id: string;
  name: string;
  description: string;
  entries: readonly KnowledgeSearchEntry[];
}

export interface KnowledgeCollectionIdentity {
  id: string;
  name: string;
  description: string;
}

/** Tokenized entries of an index; built once per index revision and cached by the service. */
export function prepareKnowledgeSearchEntries(index: StoredKnowledgeIndex): KnowledgeSearchEntry[] {
  return index.files.flatMap((file) =>
    file.chunks.map((chunk, index) => {
      const vector = chunk.vector ? decodeVector(chunk.vector) : undefined;
      return {
        path: file.path,
        evidence: { sourceSha256: file.sha256, chunkOrdinal: index + 1 },
        ...(Number.isFinite(file.mtimeMs) && file.mtimeMs > 0 ? { source: { kind: "file" as const, date: new Date(file.mtimeMs).toISOString(), dateKind: "modified" as const } } : {}),
        chunk,
        document: toBm25Document([basename(file.path), chunk.heading ?? "", chunk.text].join("\n")),
        ...(vector ? { vector } : {}),
      };
    }),
  );
}

/**
 * The collection a `collection` argument names: exact id or name (case-insensitive), otherwise the
 * one whose name and description share the most words with it; undefined when none does.
 */
export function resolveKnowledgeCollectionArgument<T extends KnowledgeCollectionIdentity>(
  collections: readonly T[],
  argument: string,
): T | undefined {
  const wanted = argument.trim().toLowerCase();
  const exact = collections.find(
    (collection) => collection.id.toLowerCase() === wanted || collection.name.trim().toLowerCase() === wanted,
  );
  if (exact) return exact;
  // Otherwise every word of the argument must appear in the name or description.
  const terms = [...new Set(tokenizeKnowledgeText(argument))];
  if (terms.length === 0) return undefined;
  let best: { collection: T; score: number } | undefined;
  for (const collection of collections) {
    if (sharedTermCount(terms, `${collection.name}\n${collection.description}`) < terms.length) continue;
    const score = sharedTermCount(terms, collection.name);
    if (!best || score > best.score) best = { collection, score };
  }
  return best?.collection;
}

export interface RankKnowledgeInput {
  collections: readonly LoadedKnowledgeCollection[];
  query: string;
  limit: number;
  /** Apply the name/description boost (automatic collection choice). */
  boostMatchingCollections: boolean;
  /** Query embedding and the identity of stored vectors it can be compared with. */
  queryVector?: { identity: string; vector: Float32Array };
  /** Cosine of each flattened entry (collections in order) computed by the native client; used when the metric is cosine. */
  vectorSimilarities?: readonly number[];
  /** Minimum similarity and mode of the searching project (defaults: 0, hybrid). */
  retrieval?: Pick<KnowledgeRetrievalSettings, "minSimilarity" | "mode"> & { metric?: KnowledgeRetrievalSettings["metric"] };
}

export interface RankedKnowledge {
  method: KnowledgeSearchMethod;
  results: KnowledgeSearchResult[];
}

function clip(text: string): string {
  return text.length <= KNOWLEDGE_RESULT_TEXT_MAX_CHARS ? text : `${text.slice(0, KNOWLEDGE_RESULT_TEXT_MAX_CHARS).trimEnd()}…`;
}

/** The project's distance metric as a score where larger is closer. */
export function vectorSimilarity(metric: KnowledgeRetrievalSettings["metric"], left: Float32Array, right: Float32Array): number {
  if (metric === "cosine") return cosineSimilarity(left, right);
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let squared = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index]! * right[index]!;
    squared += (left[index]! - right[index]!) ** 2;
  }
  return metric === "dot" ? dot : 1 / (1 + Math.sqrt(squared));
}

export function rankKnowledge(input: RankKnowledgeInput): RankedKnowledge {
  const terms = knowledgeQueryTerms(input.query);
  const flat: { collection: LoadedKnowledgeCollection; entry: KnowledgeSearchEntry }[] = [];
  for (const collection of input.collections) {
    for (const entry of collection.entries) flat.push({ collection, entry });
  }
  const keyword = bm25Scores(
    terms,
    flat.map((item) => item.entry.document),
  );
  let method: KnowledgeSearchMethod = "bm25";
  let scores = keyword;
  const queryVector = input.queryVector;
  const minimum = input.retrieval?.minSimilarity ?? 0;
  if (queryVector) {
    let compared = 0;
    const metric = input.retrieval?.metric ?? "cosine";
    const precomputed = metric === "cosine" && input.vectorSimilarities?.length === flat.length ? input.vectorSimilarities : undefined;
    const vector = flat.map((item, position) => {
      const stored = item.entry.vector;
      if (!stored || item.entry.chunk.vectorIdentity !== queryVector.identity) return 0;
      compared += 1;
      const similarity = precomputed ? precomputed[position]! : vectorSimilarity(metric, queryVector.vector, stored);
      // Below the project's minimum a chunk takes no part in the vector ranking.
      return similarity >= minimum ? Math.max(0, similarity) : 0;
    });
    if (compared > 0 && input.retrieval?.mode === "vector") {
      method = "vector";
      scores = vector;
    } else if (compared > 0) {
      method = "hybrid";
      scores = fuseReciprocalRanks(keyword, vector);
    }
  }
  const boosted = new Set(
    input.boostMatchingCollections
      ? input.collections
          .filter((collection) => sharedTermCount(terms, `${collection.name}\n${collection.description}`) > 0)
          .map((collection) => collection.id)
      : [],
  );
  const ranked = flat
    .map((item, index) => ({
      item,
      index,
      score: scores[index]! * (boosted.has(item.collection.id) ? KNOWLEDGE_COLLECTION_MATCH_BOOST : 1),
    }))
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, input.limit);
  return {
    method,
    results: ranked.map(({ item, score }) => ({
      collectionId: item.collection.id,
      collectionName: item.collection.name,
      path: item.entry.path,
      ...(item.entry.evidence ? { evidence: item.entry.evidence } : {}),
      ...(item.entry.chunk.page !== undefined ? { page: item.entry.chunk.page } : {}),
      startLine: item.entry.chunk.startLine,
      endLine: item.entry.chunk.endLine,
      ...(item.entry.chunk.heading ? { heading: item.entry.chunk.heading } : {}),
      score: Math.round(score * 10_000) / 10_000,
      text: clip(item.entry.chunk.text),
      ...(item.entry.source ? { source: item.entry.source } : {}),
    })),
  };
}

/**
 * One search over the visible collections: the collection argument picks one of them, the query
 * is embedded when stored vectors of the embedder's identity exist, and chunks are ranked.
 * Indexes are loaded through `loadEntries`; nothing here reads files or the network itself.
 */
export async function searchKnowledgeCollections(input: {
  visible: readonly KnowledgeCollectionIdentity[];
  query: unknown;
  collection?: string;
  limit?: number;
  loadEntries: (collectionId: string) => Promise<readonly KnowledgeSearchEntry[] | undefined>;
  embedder: KnowledgeEmbeddingProvider | undefined;
  /** The searching project's settings; the defaults without a project. */
  retrieval?: KnowledgeRetrievalSettings;
}): Promise<KnowledgeSearchResponse> {
  const retrieval = input.retrieval ?? DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS;
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query) throw new KnowledgeRequestError("Enter words to search for.");
  if (query.length > KNOWLEDGE_QUERY_MAX_CHARS) {
    throw new KnowledgeRequestError(`Queries can be at most ${KNOWLEDGE_QUERY_MAX_CHARS} characters.`);
  }
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? retrieval.topN ?? KNOWLEDGE_SEARCH_DEFAULT_LIMIT), 1), KNOWLEDGE_SEARCH_MAX_LIMIT);
  let selected = input.visible;
  const argument = input.collection?.trim();
  if (argument) {
    const match = resolveKnowledgeCollectionArgument(input.visible, argument);
    if (!match) {
      const names = input.visible.map((collection) => collection.name).join(", ");
      throw new KnowledgeRequestError(
        names
          ? `No knowledge collection matches "${argument}". Available collections: ${names}.`
          : "There are no knowledge collections for this project.",
      );
    }
    selected = [match];
  }
  const collections: LoadedKnowledgeCollection[] = [];
  for (const collection of selected) {
    const entries = await input.loadEntries(collection.id);
    if (entries) collections.push({ id: collection.id, name: collection.name, description: collection.description, entries });
  }
  let queryVector: { identity: string; vector: Float32Array } | undefined;
  let embeddingNote: string | undefined;
  // Keyword mode never embeds the query: no engine start and no request.
  const embedder = retrieval.mode === "keyword" ? undefined : input.embedder;
  if (embedder && collections.some((collection) => collection.entries.some((entry) => entry.chunk.vectorIdentity === embedder.identity))) {
    try {
      const [vector] = await embedder.embed([query]);
      if (vector) queryVector = { identity: embedder.identity, vector };
    } catch (error) {
      embeddingNote = `Keyword search only: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  let vectorSimilarities: number[] | undefined;
  if (queryVector && (retrieval.metric ?? "cosine") === "cosine") {
    vectorSimilarities = [];
    for (const collection of collections) {
      const identity = queryVector.identity;
      const entries = collection.entries;
      vectorSimilarities.push(
        ...(await nativeCosine().scores({
          owner: entries,
          refs: entries.map((entry) => (entry.chunk.vectorIdentity === identity ? entry.vector : undefined)),
          resolve: (ref) => ref as Float32Array | undefined,
          query: queryVector.vector,
        })),
      );
    }
  }
  const ranked = rankKnowledge({
    collections,
    query,
    limit,
    boostMatchingCollections: !argument,
    ...(queryVector ? { queryVector } : {}),
    ...(vectorSimilarities ? { vectorSimilarities } : {}),
    retrieval,
  });
  if (retrieval.mode === "vector" && ranked.method !== "vector" && !embeddingNote) {
    embeddingNote = "Keyword search only: this project searches by vectors, but no chunk has a vector of the current embedding model.";
  }
  return {
    method: ranked.method,
    collections: selected.map((collection) => ({ id: collection.id, name: collection.name })),
    results: ranked.results,
    ...(embeddingNote ? { embeddingNote } : {}),
  };
}
