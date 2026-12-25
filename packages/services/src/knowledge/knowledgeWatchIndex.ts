import { isAbsolute, relative, sep } from "node:path";
import { KNOWLEDGE_MAX_CHUNKS, KNOWLEDGE_MAX_FILES } from "./knowledgeIndexer.js";
import type {
  StoredKnowledgeCollection,
  StoredKnowledgeIndex,
  StoredKnowledgeSource,
} from "./knowledgeStore.js";

export function knowledgeSourceIncludes(source: StoredKnowledgeSource, path: string): boolean {
  if (source.path === path) return true;
  const tail = relative(source.path, path);
  return (
    source.kind === "folder" && tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail)
  );
}

/** Opting one source into watch must not refresh another source that the user left manual. */
export function mergeKnowledgeWatchIndex(
  next: StoredKnowledgeIndex,
  previous: StoredKnowledgeIndex | undefined,
  collection: StoredKnowledgeCollection,
): StoredKnowledgeIndex {
  const keep = (path: string) =>
    collection.sources.some((source) => knowledgeSourceIncludes(source, path)) &&
    !collection.sources.some((source) => source.watch && knowledgeSourceIncludes(source, path));
  const files = [...next.files, ...(previous?.files.filter((file) => keep(file.path)) ?? [])].sort(
    (a, b) => a.path.localeCompare(b.path),
  );
  if (
    files.length > KNOWLEDGE_MAX_FILES ||
    files.reduce((sum, file) => sum + file.chunks.length, 0) > KNOWLEDGE_MAX_CHUNKS
  ) {
    throw new Error(
      "Automatic refresh reached the collection limit. Run Reindex to review the bounded index.",
    );
  }
  return {
    ...next,
    files,
    skipped: [
      ...next.skipped,
      ...(previous?.skipped.filter((entry) => keep(entry.path)) ?? []),
    ].slice(0, 1_000),
    ...(previous?.embeddingError ? { embeddingError: previous.embeddingError } : {}),
  };
}
