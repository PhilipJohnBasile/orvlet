// Completed-index inspection belongs to the knowledge owner; no source reads or inference.
import { createHash } from "node:crypto";
import {
  isSecretFilePath,
  knowledgeInspectionRequestSchema,
  knowledgeInspectionResponseSchema,
  type KnowledgeInspectionRequest,
  type KnowledgeInspectionResponse,
} from "@orvlet/shared";
import {
  isKnowledgeCollectionVisible,
  KnowledgeRequestError,
  resolveKnowledgeWorkspace,
} from "./knowledgeModel.js";
import type {
  StoredKnowledgeCollection,
  StoredKnowledgeConfig,
  StoredKnowledgeFile,
  StoredKnowledgeIndex,
} from "./knowledgeStore.js";
import {
  knowledgeChunkLocation,
  knowledgeFileSnapshot,
  knowledgeSourceContains,
  projectKnowledgeRelationships,
} from "./knowledgeRelationships.js";
import { verifyAssistantPageCitations } from "./verifiablePageCitations.js";

interface InspectionAccess {
  readConfig(): Promise<StoredKnowledgeConfig>;
  loadIndex(id: string): Promise<{ index: StoredKnowledgeIndex; signature: string } | undefined>;
}

function visibleFile(file: StoredKnowledgeFile, collection: StoredKnowledgeCollection): boolean {
  if (isSecretFilePath(file.path)) return false;
  return collection.sources.some((source) => knowledgeSourceContains(source, file.path));
}

export async function inspectKnowledgeIndex(
  access: InspectionAccess,
  input: KnowledgeInspectionRequest,
): Promise<KnowledgeInspectionResponse> {
  const parsed = knowledgeInspectionRequestSchema.safeParse(input);
  if (!parsed.success) throw new KnowledgeRequestError("Invalid knowledge inspection request.");
  const request = parsed.data;
  const workspace = resolveKnowledgeWorkspace(request.workspace);
  const select = (config: StoredKnowledgeConfig) => {
    const collection = config.collections.find((entry) => entry.id === request.collectionId);
    if (!collection || !isKnowledgeCollectionVisible(collection, workspace)) {
      throw new KnowledgeRequestError(
        "This knowledge collection is not available in this workspace.",
      );
    }
    return collection;
  };
  const collection = select(await access.readConfig());
  const definition = JSON.stringify(collection);
  const loaded = await access.loadIndex(collection.id);
  const latest = await access.loadIndex(collection.id);
  const current = select(await access.readConfig());
  if (definition !== JSON.stringify(current) || loaded?.signature !== latest?.signature)
    return { status: "stale" };
  if (!loaded) return request.revision ? { status: "stale" } : { status: "not-indexed" };

  const revision = createHash("sha256").update(loaded.signature).update(definition).digest("hex");
  if (request.revision && request.revision !== revision) return { status: "stale" };
  const { index } = loaded;
  const files = index.files.filter((file) => visibleFile(file, collection));
  const base = {
    collectionId: collection.id,
    collectionName: collection.name,
    revision,
    indexedAt: index.indexedAt,
    chunkingVersion: index.chunkingVersion,
    offset: request.offset,
  };
  const nextOffset = (total: number) =>
    request.offset + request.limit < total ? request.offset + request.limit : null;
  let response: KnowledgeInspectionResponse;
  if (request.view === "relationships") {
    response = {
      status: "relationships",
      ...base,
      ...projectKnowledgeRelationships({ collection, index, files, ...request }),
    };
  } else if (request.filePath !== undefined) {
    const file = files.find((entry) => entry.path === request.filePath);
    if (!file)
      throw new KnowledgeRequestError(
        "This file is not in the collection's current index. Refresh the index view.",
      );
    response = {
      status: "chunks",
      ...base,
      file: knowledgeFileSnapshot(file),
      total: file.chunks.length,
      nextOffset: nextOffset(file.chunks.length),
      chunks: file.chunks.slice(request.offset, request.offset + request.limit).map((chunk, i) => ({
        ...knowledgeChunkLocation(chunk, request.offset + i + 1),
        text: chunk.text,
      })),
    };
  } else {
    const needle = request.filter?.trim().toLowerCase() ?? "";
    const filtered = files
      .filter((file) => file.path.toLowerCase().includes(needle))
      .sort((a, b) => a.path.localeCompare(b.path));
    response = {
      status: "files",
      ...base,
      total: filtered.length,
      nextOffset: nextOffset(filtered.length),
      files: filtered
        .slice(request.offset, request.offset + request.limit)
        .map(knowledgeFileSnapshot),
    };
  }
  const checked = knowledgeInspectionResponseSchema.safeParse(response);
  if (!checked.success)
    throw new KnowledgeRequestError(
      "This index cannot be inspected. Reindex the collection to rebuild it.",
    );
  return checked.data;
}

export async function verifyKnowledgeCollectionCitations(
  access: InspectionAccess,
  request: { collectionId: string; text: string },
  missingMessage: string,
) {
  const config = await access.readConfig();
  const collection = config.collections.find((candidate) => candidate.id === request.collectionId);
  if (!collection) throw new KnowledgeRequestError(missingMessage);
  const entry = await access.loadIndex(collection.id);
  if (!entry) return { indexed: false, results: [] };
  return {
    indexed: true,
    results: verifyAssistantPageCitations(String(request.text ?? "").slice(0, 200_000), entry.index.files),
  };
}
