// Answers of the code map (specs/code-map.md): the rendering behind the CodeMap tool and the Settings
// preview, from a built index. The service owns the index; this module only reads it (and, for a
// slice, the one project file the slice shows).
import { basename } from "node:path";
import { CODE_MAP_BUDGET_DEFAULT_TOKENS, CODE_MAP_TEXT_MAX_CHARS, type CodeMapQuery, type CodeMapQueryResult } from "@orvlet/shared";
import { KNOWLEDGE_EMBEDDING_BATCH_SIZE, type KnowledgeEmbeddingProvider } from "../knowledge/knowledgeEmbeddings.js";
import { decodeVector, encodeVector } from "../knowledge/knowledgeStore.js";
import {
  buildCodeGraph,
  matchFocusFiles,
  pageRank,
  personalizationFor,
  rankDefinitions,
  renderRepoMap,
} from "./codeMapGraph.js";
import type { StoredCodeChunk, StoredCodeMapIndex } from "./codeMapModel.js";
import {
  buildArchitectureDiagram,
  findSymbols,
  renderFileDependencies,
  renderOutline,
  renderScopeSlice,
  renderSymbolDependencies,
  renderSymbolMatches,
} from "./codeMapNavigation.js";
import { buildCodeContextPacket, type CodeMapPacketDeps } from "./codeMapPacket.js";
import { CodeMapRequestError, errorMessage, readProjectFile, type CachedIndex } from "./codeMapProjectFile.js";
import { nativeCosine } from "../knowledge/nativeCosine.js";
import { chunkSearchText, prepareCodeSearchDocuments, searchCodeChunks } from "./codeMapSearch.js";
import { discoverTopics } from "./codeMapTopics.js";

export { CodeMapRequestError, errorMessage, readProjectFile, type CachedIndex } from "./codeMapProjectFile.js";

export const CODE_MAP_TOPICS_NEED_EMBEDDINGS =
  "Topics need embeddings: choose a provider in Settings → Knowledge, then press Build embeddings in Settings → Code map.";

const DEFAULT_LIMIT = 20;
const SEARCH_DEFAULT_LIMIT = 8;

export interface CodeMapEmbeddingsAccess {
  /** Never loads a key or starts the engine. */
  identity(): Promise<string | undefined>;
  current(): Promise<KnowledgeEmbeddingProvider | undefined>;
}

function bounded(text: string): { text: string; truncated: boolean } {
  return text.length > CODE_MAP_TEXT_MAX_CHARS
    ? { text: `${text.slice(0, CODE_MAP_TEXT_MAX_CHARS)}\n[truncated]`, truncated: true }
    : { text, truncated: false };
}

/** Embeds chunks without a vector of the provider's identity; a failure is reported, not thrown. */
export async function embedCodeChunks(
  chunks: StoredCodeChunk[],
  embedder: KnowledgeEmbeddingProvider,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (embedder.refreshIdentity) {
    // Learn the encoder's current identity first so stale vectors are rebuilt, not trusted.
    try {
      await embedder.refreshIdentity(signal);
    } catch (error) {
      if (signal.aborted) throw error;
      return errorMessage(error);
    }
  }
  const pending = chunks.filter((chunk) => chunk.vectorIdentity !== embedder.identity || !chunk.vector);
  for (let start = 0; start < pending.length; start += KNOWLEDGE_EMBEDDING_BATCH_SIZE) {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Embedding was cancelled.");
    const batch = pending.slice(start, start + KNOWLEDGE_EMBEDDING_BATCH_SIZE);
    try {
      const vectors = await embedder.embed(batch.map(chunkSearchText), signal);
      batch.forEach((chunk, index) => {
        chunk.vector = encodeVector(vectors[index]!);
        chunk.vectorIdentity = embedder.identity;
      });
    } catch (error) {
      if (signal.aborted) throw error;
      return errorMessage(error);
    }
  }
  return undefined;
}

export function createCodeMapAnswerer(deps: { embeddings?: CodeMapEmbeddingsAccess; packet: CodeMapPacketDeps }) {
  function uniformRank(entry: CachedIndex): Map<string, number> {
    if (!entry.uniformRank) {
      const graph = buildCodeGraph(entry.index.files);
      const ranked = rankDefinitions(graph, pageRank(graph, personalizationFor(graph, {})));
      entry.uniformRank = new Map(ranked.map((item) => [`${item.file}:${item.definition}`, item.rank]));
    }
    return entry.uniformRank;
  }

  function fileIndexFor(index: StoredCodeMapIndex, path: string): number {
    const matches = matchFocusFiles(index.files, [path], index.root);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      throw new CodeMapRequestError(
        `Several indexed files match ${path}: ${matches.slice(0, 5).map((at) => index.files[at]!.path).join(", ")}. Use the path from the project folder.`,
      );
    }
    throw new CodeMapRequestError(`${path} is not in the code map (only TypeScript, JavaScript and Python files are indexed).`);
  }

  async function answer(entry: CachedIndex, query: CodeMapQuery, note?: string, signal?: AbortSignal): Promise<CodeMapQueryResult> {
    const index = entry.index;
    const files = index.files;
    const limit = query.limit ?? DEFAULT_LIMIT;
    const base = { action: query.action, indexedFiles: files.length, ...(note ? { note } : {}) };
    const done = (text: string, extra: Partial<CodeMapQueryResult> = {}): CodeMapQueryResult => {
      const cut = bounded(text);
      return { ...base, ...extra, text: cut.text, ...(cut.truncated || extra.truncated ? { truncated: true } : {}) };
    };
    switch (query.action) {
      case "map": {
        const focus = { focusFiles: query.focusFiles ?? [], focusSymbols: query.focusSymbols ?? [] };
        const graph = buildCodeGraph(files, focus);
        const ranked = rankDefinitions(graph, pageRank(graph, personalizationFor(graph, focus, index.root)));
        const budget = query.budgetTokens ?? CODE_MAP_BUDGET_DEFAULT_TOKENS;
        const map = renderRepoMap(files, ranked, budget);
        const focusText = [...focus.focusFiles, ...focus.focusSymbols];
        const header =
          `Repository map of ${files.length} indexed files, ranked by PageRank over definitions and references` +
          `${focusText.length > 0 ? ` around ${focusText.slice(0, 10).join(", ")}` : ""}: ${map.definitions} definitions in ` +
          `${map.files} files, about ${map.tokens} of ${budget} tokens${map.truncated ? " (lower-ranked definitions left out)" : ""}.`;
        return done(map.text ? `${header}\n\n${map.text}` : `${header}\n\n(No definitions fit the budget.)`, { truncated: map.truncated });
      }
      case "symbols": {
        const wanted = query.query ?? query.symbol;
        if (!wanted) throw new CodeMapRequestError("Give a symbol name in `query`.");
        const ranks = uniformRank(entry);
        const matches = findSymbols(files, wanted, limit, (file, definition) => ranks.get(`${file}:${definition}`) ?? 0);
        if (matches.length === 0) return done(`No definitions match "${wanted}".`);
        return done(`Definitions matching "${wanted}" (${matches.length}):\n${renderSymbolMatches(files, matches)}`);
      }
      case "outline": {
        if (!query.path) throw new CodeMapRequestError("Give the file in `path`.");
        return done(renderOutline(files[fileIndexFor(index, query.path)]!));
      }
      case "slice": {
        let fileIndex: number;
        let line: number;
        if (query.path && query.line !== undefined) {
          fileIndex = fileIndexFor(index, query.path);
          line = query.line;
        } else if (query.symbol || query.query) {
          const wanted = (query.symbol ?? query.query)!;
          const ranks = uniformRank(entry);
          const [best] = findSymbols(files, wanted, 1, (file, definition) => ranks.get(`${file}:${definition}`) ?? 0);
          if (!best) throw new CodeMapRequestError(`No definitions match "${wanted}".`);
          fileIndex = best.file;
          line = files[best.file]!.definitions[best.definition]!.line;
        } else {
          throw new CodeMapRequestError("Give `path` and `line`, or a `symbol`.");
        }
        const file = files[fileIndex]!;
        const text = await readProjectFile(index.root, file.path);
        return done(renderScopeSlice(file, text, line));
      }
      case "dependencies": {
        const graph = buildCodeGraph(files);
        if (query.symbol || query.query) {
          const rendered = renderSymbolDependencies(graph, (query.symbol ?? query.query)!, limit);
          if (!rendered) throw new CodeMapRequestError(`No definition named "${query.symbol ?? query.query}" is in the code map.`);
          return done(rendered);
        }
        if (query.path) return done(renderFileDependencies(graph, fileIndexFor(index, query.path), limit));
        throw new CodeMapRequestError("Give a `symbol` or a `path`.");
      }
      case "architecture": {
        const diagram = buildArchitectureDiagram(buildCodeGraph(files));
        return done(
          `Architecture of ${basename(index.root)}: ${diagram.modules} modules (folders at depth ${diagram.depth}) and the ` +
            `${diagram.edges} heaviest dependencies; an arrow points from a module to a module it uses, thick arrows are the heaviest quarter.\n\n` +
            "```mermaid\n" +
            `${diagram.mermaid}\n` +
            "```",
        );
      }
      case "topics": {
        const identity = await deps.embeddings?.identity().catch(() => undefined);
        const topics = identity ? discoverTopics({ files, chunks: index.chunks, identity, decode: decodeVector }) : undefined;
        if (!topics) throw new CodeMapRequestError(CODE_MAP_TOPICS_NEED_EMBEDDINGS);
        const blocks = topics.map(
          (topic, position) =>
            `Topic ${position + 1} (${topic.files.length} files): ${topic.label.join(", ") || "(no label)"}\n` +
            topic.files.slice(0, limit).map((path) => `  ${path}`).join("\n") +
            (topic.files.length > limit ? `\n  … ${topic.files.length - limit} more` : ""),
        );
        return done(`${topics.length} topics from k-means over the files' embeddings (${identity}):\n\n${blocks.join("\n\n")}`);
      }
      case "packet": {
        // The envelope carries its own bound (the budget); `bounded` would cut a valid packet.
        return buildCodeContextPacket(entry, query, deps.packet, note, signal);
      }
      case "search": {
        const wanted = query.query;
        if (!wanted) throw new CodeMapRequestError("Give words or code to search for in `query`.");
        entry.documents ??= prepareCodeSearchDocuments(index.chunks);
        let queryVector: Float32Array | undefined;
        let vectorIdentity: string | undefined;
        let searchNote: string | undefined;
        const identity = await deps.embeddings?.identity().catch(() => undefined);
        if (identity && index.chunks.some((chunk) => chunk.vectorIdentity === identity && chunk.vector)) {
          try {
            const embedder = await deps.embeddings!.current();
            if (embedder && embedder.identity === identity) {
              [queryVector] = await embedder.embed([wanted], signal);
              vectorIdentity = identity;
            }
          } catch (error) {
            searchNote = `Semantic ranking was not used: ${errorMessage(error)}`;
          }
        } else if (identity) {
          searchNote = "This code map has no embeddings of the current provider; press Build embeddings in Settings → Code map for semantic ranking.";
        }
        const vectorSimilarities =
          queryVector && vectorIdentity
            ? await nativeCosine().scores({
                owner: (entry.cosineOwner ??= {}),
                refs: index.chunks.map((chunk) => (chunk.vectorIdentity === vectorIdentity ? chunk.vector : undefined)),
                resolve: (ref) => (typeof ref === "string" ? decodeVector(ref) : undefined),
                query: queryVector,
              })
            : undefined;
        const result = searchCodeChunks({
          chunks: index.chunks,
          ...(vectorSimilarities ? { vectorSimilarities } : {}),
          documents: entry.documents,
          query: wanted,
          limit: query.limit ?? SEARCH_DEFAULT_LIMIT,
          ...(queryVector && vectorIdentity ? { queryVector, vectorIdentity } : {}),
          decode: decodeVector,
        });
        const signalsText = result.signals.length > 0 ? result.signals.join(" + ") : "none";
        const blocks = result.hits.map((hit, position) => {
          const chunk = index.chunks[hit.chunk]!;
          const lines = chunk.startLine === chunk.endLine ? `line ${chunk.startLine}` : `lines ${chunk.startLine}–${chunk.endLine}`;
          return `[${position + 1}] ${chunk.path}, ${lines}${chunk.symbol ? ` (${chunk.symbol})` : ""}\n${chunk.text}`;
        });
        const header =
          result.hits.length > 0
            ? `Code search for "${wanted}" (${signalsText}, fused by reciprocal rank): ${result.hits.length} passages.`
            : `No code in the code map matches "${wanted}".`;
        const combinedNote = [note, searchNote].filter(Boolean).join(" ");
        return {
          ...done([header, ...blocks].join("\n\n")),
          signals: result.signals,
          ...(combinedNote ? { note: combinedNote } : {}),
        };
      }
    }
  }

  return answer;
}
