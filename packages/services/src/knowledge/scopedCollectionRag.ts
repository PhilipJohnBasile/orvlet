// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Read-only single-collection scoped RAG backend for `orvlet mcp serve --collection <id>`
// (specs/hybrid-document-rag.md, ledger row #3278). Refuses cross-collection and unexposed access.
import { isSecretFilePath } from "@orvlet/shared";
import {
  assertScopedCollectionAccess,
  SCOPED_RAG_DEFAULT_LIMIT,
  SCOPED_RAG_MAX_LIMIT,
  SCOPED_RAG_MAX_PASSAGE_CHARS,
  type ScopedRagPassageItem,
} from "@orvlet/shared/knowledge-rag-mcp";
import { prepareKnowledgeSearchEntries, rankKnowledge } from "./knowledgeSearch.js";
import { createKnowledgeStore, type StoredKnowledgeChunk, type StoredKnowledgeFile } from "./knowledgeStore.js";
import { computeChunkContentSha256 } from "./verifiablePageCitations.js";
export { createKnowledgeStore } from "./knowledgeStore.js";

export class ScopedRagAccessError extends Error {
  constructor(
    public readonly code: "refused" | "not_found" | "not_indexed",
    message: string,
  ) {
    super(message);
    this.name = "ScopedRagAccessError";
  }
}

export interface ScopedCollectionSearchRequest {
  collectionId: string;
  query: string;
  limit?: number;
  requestedCollectionId?: string;
}

export interface ScopedCollectionSearchResult {
  collectionId: string;
  collectionName: string;
  query: string;
  results: ScopedRagPassageItem[];
}

export interface ScopedCollectionReadPassageRequest {
  collectionId: string;
  path: string;
  chunkOrdinal?: number;
  pageNumber?: number;
  slideNumber?: number;
  requestedCollectionId?: string;
}

export interface ScopedCollectionReadPassageResult {
  collectionId: string;
  collectionName: string;
  path: string;
  passages: ScopedRagPassageItem[];
  truncated: boolean;
}

export interface ScopedCollectionRagBackend {
  searchCollection(request: ScopedCollectionSearchRequest): Promise<ScopedCollectionSearchResult>;
  readCollectionPassage(request: ScopedCollectionReadPassageRequest): Promise<ScopedCollectionReadPassageResult>;
}

function toPassageItem(input: {
  collectionId: string;
  collectionName: string;
  path: string;
  chunkOrdinal: number;
  chunk: StoredKnowledgeChunk;
  score?: number;
}): ScopedRagPassageItem {
  const { chunk } = input;
  const pageNumber = chunk.pageNumber ?? chunk.page;
  const clipped =
    chunk.text.length > SCOPED_RAG_MAX_PASSAGE_CHARS
      ? `${chunk.text.slice(0, SCOPED_RAG_MAX_PASSAGE_CHARS - 1)}…`
      : chunk.text;
  return {
    collectionId: input.collectionId,
    collectionName: input.collectionName,
    path: input.path,
    chunkOrdinal: input.chunkOrdinal,
    ...(chunk.heading ? { heading: chunk.heading } : {}),
    ...(pageNumber !== undefined ? { pageNumber } : {}),
    ...(chunk.slideNumber !== undefined ? { slideNumber: chunk.slideNumber } : {}),
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    ...(chunk.charStart !== undefined ? { charStart: chunk.charStart } : {}),
    ...(chunk.charEnd !== undefined ? { charEnd: chunk.charEnd } : {}),
    ...(chunk.byteStart !== undefined ? { byteStart: chunk.byteStart } : {}),
    ...(chunk.byteEnd !== undefined ? { byteEnd: chunk.byteEnd } : {}),
    contentSha256: chunk.contentSha256 ?? computeChunkContentSha256(chunk.text),
    ...(input.score !== undefined ? { score: input.score } : {}),
    text: clipped,
  };
}

function resolveFileInCollection(files: readonly StoredKnowledgeFile[], requestedPath: string): StoredKnowledgeFile {
  const trimmed = requestedPath.trim();
  if (isSecretFilePath(trimmed)) {
    throw new ScopedRagAccessError("refused", "Access refused: secret files are never exposed via scoped RAG MCP.");
  }
  const visible = files.filter((file) => !isSecretFilePath(file.path));
  const exact = visible.find((file) => file.path === trimmed);
  if (exact) return exact;
  const suffix = `/${trimmed.replace(/^\/+/u, "")}`;
  const suffixMatches = visible.filter((file) => file.path.endsWith(suffix));
  if (suffixMatches.length === 1) return suffixMatches[0]!;
  if (suffixMatches.length > 1) {
    throw new ScopedRagAccessError(
      "not_found",
      `Multiple indexed documents in this collection match "${trimmed}". Pass the full indexed path.`,
    );
  }
  throw new ScopedRagAccessError(
    "not_found",
    `Document "${trimmed}" is not indexed in collection; cross-collection and arbitrary filesystem reads are refused.`,
  );
}

/** Creates a read-only local-store backend strictly isolated to a single opt-in collection. */
export function createLocalScopedCollectionRag(knowledgeDir?: string): ScopedCollectionRagBackend {
  const store = createKnowledgeStore(knowledgeDir);

  async function loadExposedCollection(boundCollectionId: string, requestedCollectionId?: string) {
    const access = assertScopedCollectionAccess(boundCollectionId, requestedCollectionId);
    if (!access.ok) throw new ScopedRagAccessError("refused", access.error);
    const config = await store.readConfig();
    const collection = config.collections.find((entry) => entry.id === boundCollectionId);
    if (!collection) {
      throw new ScopedRagAccessError("not_found", `Knowledge collection ${boundCollectionId} does not exist.`);
    }
    if (collection.exposeAsScopedMcp !== true) {
      throw new ScopedRagAccessError(
        "refused",
        `Collection "${collection.name}" (${boundCollectionId}) is not exposed for scoped RAG MCP. Enable "Expose as scoped RAG MCP" in Settings → Knowledge first.`,
      );
    }
    const index = await store.readIndex(boundCollectionId);
    if (!index) {
      throw new ScopedRagAccessError(
        "not_indexed",
        `Collection "${collection.name}" (${boundCollectionId}) has no completed index yet.`,
      );
    }
    return { collection, index };
  }

  return {
    async searchCollection(request) {
      const { collection, index } = await loadExposedCollection(request.collectionId, request.requestedCollectionId);
      const safeIndex = {
        ...index,
        files: index.files.filter((file) => !isSecretFilePath(file.path)),
      };
      const entries = prepareKnowledgeSearchEntries(safeIndex);
      const limit = Math.min(Math.max(1, Math.trunc(request.limit ?? SCOPED_RAG_DEFAULT_LIMIT)), SCOPED_RAG_MAX_LIMIT);
      const ranked = rankKnowledge({
        collections: [{ id: collection.id, name: collection.name, description: collection.description, entries }],
        query: request.query,
        limit,
        boostMatchingCollections: false,
      });
      const fileMap = new Map(safeIndex.files.map((file) => [file.path, file]));
      const results = ranked.results.flatMap((hit) => {
        const file = fileMap.get(hit.path);
        const ordinal = hit.evidence?.chunkOrdinal ?? 1;
        const chunk = file?.chunks[ordinal - 1];
        if (!chunk) return [];
        return [
          toPassageItem({
            collectionId: collection.id,
            collectionName: collection.name,
            path: hit.path,
            chunkOrdinal: ordinal,
            chunk,
            score: hit.score,
          }),
        ];
      });
      return {
        collectionId: collection.id,
        collectionName: collection.name,
        query: request.query,
        results,
      };
    },

    async readCollectionPassage(request) {
      const { collection, index } = await loadExposedCollection(request.collectionId, request.requestedCollectionId);
      const file = resolveFileInCollection(index.files, request.path);
      const indexedChunks = file.chunks.map((chunk, i) => ({ chunk, ordinal: i + 1 }));
      let selected = indexedChunks;
      if (request.chunkOrdinal !== undefined) {
        selected = indexedChunks.filter((entry) => entry.ordinal === request.chunkOrdinal);
      } else if (request.slideNumber !== undefined) {
        selected = indexedChunks.filter((entry) => entry.chunk.slideNumber === request.slideNumber);
      } else if (request.pageNumber !== undefined) {
        selected = indexedChunks.filter(
          (entry) => (entry.chunk.pageNumber ?? entry.chunk.page) === request.pageNumber,
        );
      }
      if (selected.length === 0) {
        throw new ScopedRagAccessError(
          "not_found",
          `No indexed passage in "${file.path}" matches the requested ordinal/page/slide.`,
        );
      }
      const passages: ScopedRagPassageItem[] = [];
      let totalChars = 0;
      let truncated = false;
      for (const entry of selected) {
        if (passages.length >= 50 || (passages.length > 0 && totalChars + entry.chunk.text.length > SCOPED_RAG_MAX_PASSAGE_CHARS)) {
          truncated = true;
          break;
        }
        const item = toPassageItem({
          collectionId: collection.id,
          collectionName: collection.name,
          path: file.path,
          chunkOrdinal: entry.ordinal,
          chunk: entry.chunk,
        });
        passages.push(item);
        totalChars += item.text.length;
      }
      return {
        collectionId: collection.id,
        collectionName: collection.name,
        path: file.path,
        passages,
        truncated,
      };
    },
  };
}
