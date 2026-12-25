// The knowledge owner delegates one admitted job; this helper has no independent queue.
import type { KnowledgeCollectionsChange } from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { runKnowledgeIndex } from "./knowledgeIndexer.js";
import { mergeKnowledgeWatchIndex } from "./knowledgeWatchIndex.js";
import { embedWatchedKnowledge } from "./knowledgeWatchEmbedding.js";
import { knowledgeWatchDefinition } from "./knowledgeWatchStatus.js";
import type { KnowledgeIndexReason } from "./knowledgeJobQueue.js";
import type { KnowledgeJobStatus } from "./knowledgeModel.js";
import type { KnowledgeEmbeddingProvider } from "./knowledgeEmbeddings.js";
import type { KnowledgePdfExtractor } from "./knowledgePdf.js";
import type { KnowledgeStore, StoredKnowledgeConfig } from "./knowledgeStore.js";

export function createKnowledgeIndexRunner(owner: {
  store: KnowledgeStore;
  now: () => number;
  statuses: Map<string, KnowledgeJobStatus>;
  generationOf: (id: string) => number;
  fire: (change: KnowledgeCollectionsChange) => void;
  invalidate: (id: string) => void;
  completed: (id: string) => void;
  resolvePdfExtractor: () => Promise<KnowledgePdfExtractor | undefined>;
  currentEmbedder: (
    config: StoredKnowledgeConfig,
  ) => Promise<KnowledgeEmbeddingProvider | undefined>;
  embeddingIdentity: (config: StoredKnowledgeConfig) => Promise<string | undefined>;
  /** A manual run's embedder: the collection's project may name its own model. */
  projectEmbedder?: (
    config: StoredKnowledgeConfig,
    collection: StoredKnowledgeConfig["collections"][number],
  ) => Promise<KnowledgeEmbeddingProvider | undefined>;
}) {
  const { store, now, statuses, fire } = owner;
  const lastProgressEvent = new Map<string, number>();
  const logger = createServiceLogger("knowledge");
  return async (
    id: string,
    signal: AbortSignal,
    generation: number,
    reason: KnowledgeIndexReason,
  ): Promise<void> => {
    const stale = () => signal.aborted || generation !== owner.generationOf(id);
    let watchDefinition: string | undefined;
    try {
      const initial = await store.readConfig();
      const requested = initial.collections.find((collection) => collection.id === id);
      if (requested) watchDefinition = knowledgeWatchDefinition(requested, initial);
      await store.withIndexLock(
        id,
        async () => {
          if (stale()) return;
          const config = await store.readConfig();
          const collection = config.collections.find((candidate) => candidate.id === id);
          if (
            !collection ||
            (reason === "watch" && !collection.sources.some((source) => source.watch))
          ) {
            statuses.delete(id);
            return;
          }
          watchDefinition = knowledgeWatchDefinition(collection, config);
          statuses.set(id, { state: "indexing", watchDefinition, statusAt: now(), progress: { processedFiles: 0, totalFiles: 0 } });
          fire({ collectionId: id, kind: "progress" });
          const [previous, pdf, embedder] = await Promise.all([
            store.readIndex(id),
            owner.resolvePdfExtractor(),
            reason === "watch" ? undefined : (owner.projectEmbedder ?? owner.currentEmbedder)(config, collection),
          ]);
          let next = await runKnowledgeIndex({
            collection:
              reason === "watch"
                ? { ...collection, sources: collection.sources.filter((source) => source.watch) }
                : collection,
            previous,
            ...(pdf ? { pdf } : {}),
            ...(embedder ? { embedder } : {}),
            signal,
            now,
            strictReads: reason === "watch",
            forceHash: reason === "watch",
            onProgress: (processedFiles, totalFiles) => {
              if (stale()) return;
              statuses.set(id, { state: "indexing", watchDefinition, statusAt: now(), progress: { processedFiles, totalFiles } });
              if (
                now() - (lastProgressEvent.get(id) ?? 0) >= 250 ||
                processedFiles === totalFiles
              ) {
                lastProgressEvent.set(id, now());
                fire({ collectionId: id, kind: "progress" });
              }
            },
          });
          if (reason === "watch") {
            next = mergeKnowledgeWatchIndex(next, previous, collection);
            const validate = await embedWatchedKnowledge({
              collection,
              config,
              index: next,
              store,
              signal,
              identity: owner.embeddingIdentity,
              provider: owner.currentEmbedder,
            });
            await validate();
          }
          next.sourceRefreshes = collection.sources
            .map((source) => ({
              path: source.path,
              at:
                reason === "watch" && !source.watch
                  ? previous?.sourceRefreshes?.find((entry) => entry.path === source.path)?.at
                  : next.indexedAt,
            }))
            .filter((entry): entry is { path: string; at: number } => entry.at !== undefined);
          if (stale()) return;
          if (
            !(await store.publishIndex(next, collection, () => !stale(), {
              embedding: config.embedding,
            }))
          ) {
            if (!stale())
              statuses.set(id, {
                state: "failed",
                watchDefinition,
                statusAt: now(),
                error:
                  "The collection changed during indexing. The previous snapshot was retained; run Reindex.",
              });
            return;
          }
          owner.invalidate(id);
          if (stale()) return;
          statuses.delete(id);
          owner.completed(id);
          logger.info("Knowledge collection indexed", {
            collectionId: id,
            files: next.files.length,
            skipped: next.skipped.length,
          });
        },
        signal,
      );
    } catch (error) {
      if (stale()) return;
      const message = error instanceof Error ? error.message : String(error);
      statuses.set(id, { state: "failed", watchDefinition, statusAt: now(), error: message });
      logger.warn("Knowledge collection indexing failed", { collectionId: id, error: message });
    } finally {
      lastProgressEvent.delete(id);
      if (generation === owner.generationOf(id)) fire({ collectionId: id, kind: "updated" });
    }
  };
}
