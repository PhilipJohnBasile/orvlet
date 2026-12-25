import { knowledgeSourceWatchRequestSchema } from "@orvlet/shared";
import {
  isKnowledgeCollectionVisible,
  KnowledgeRequestError,
  resolveKnowledgeWorkspace,
} from "./knowledgeModel.js";
import type { KnowledgeStore, StoredKnowledgeConfig } from "./knowledgeStore.js";

/** The owner captures an exact provider identity; renderer-supplied consent is never authoritative. */
export async function saveKnowledgeWatchConsent(
  request: unknown,
  store: KnowledgeStore,
  identity: (config: StoredKnowledgeConfig) => Promise<string | undefined>,
  now: () => number,
) {
  const parsed = knowledgeSourceWatchRequestSchema.safeParse(request);
  if (!parsed.success) throw new KnowledgeRequestError("Invalid knowledge source watch request.");
  const input = parsed.data;
  const before = await store.readConfig();
  if (input.embeddingIdentity) {
    if (!input.enabled || input.embeddingIdentity !== (await identity(before))) {
      throw new KnowledgeRequestError(
        "The embedding provider changed or is unavailable. Review its current endpoint and model before authorizing automatic embeddings.",
      );
    }
  }
  await store.updateConfig((config) => {
    const collection = config.collections.find((entry) => entry.id === input.id);
    if (
      !collection ||
      !isKnowledgeCollectionVisible(collection, resolveKnowledgeWorkspace(input.workspace))
    )
      throw new KnowledgeRequestError("This knowledge collection no longer exists.");
    const source = collection.sources.find((entry) => entry.path === input.path);
    if (!source) throw new KnowledgeRequestError("This knowledge source no longer exists.");
    if (
      input.embeddingIdentity &&
      JSON.stringify(config.embedding) !== JSON.stringify(before.embedding)
    )
      throw new KnowledgeRequestError("The embedding provider changed. Review it and try again.");
    if ((source.watchRevision ?? 0) >= Number.MAX_SAFE_INTEGER)
      throw new KnowledgeRequestError(
        "This source's watch revision limit was reached. Remove and add the source again.",
      );
    source.watch = input.enabled;
    source.watchRevision = (source.watchRevision ?? 0) + 1;
    if (input.embeddingIdentity === null) delete source.watchEmbeddingIdentity;
    else if (input.embeddingIdentity !== undefined)
      source.watchEmbeddingIdentity = input.embeddingIdentity;
    collection.updatedAt = now();
  });
  return input;
}
