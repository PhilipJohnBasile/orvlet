import { embedKnowledgeMissing } from "./knowledgeIndexer.js";
import { knowledgeSourceIncludes } from "./knowledgeWatchIndex.js";
import type { KnowledgeEmbeddingProvider } from "./knowledgeEmbeddings.js";
import type {
  KnowledgeStore,
  StoredKnowledgeCollection,
  StoredKnowledgeConfig,
  StoredKnowledgeIndex,
} from "./knowledgeStore.js";

const REAUTHORIZE =
  "Automatic embeddings authorization changed. Review the provider and enable automatic embeddings again, or turn them off for keyword-only refresh.";

/** Only separately consented sources can start an encoder or send passage text automatically. */
export async function embedWatchedKnowledge(input: {
  collection: StoredKnowledgeCollection;
  config: StoredKnowledgeConfig;
  index: StoredKnowledgeIndex;
  store: KnowledgeStore;
  signal: AbortSignal;
  identity(config: StoredKnowledgeConfig): Promise<string | undefined>;
  provider(config: StoredKnowledgeConfig): Promise<KnowledgeEmbeddingProvider | undefined>;
}): Promise<() => Promise<void>> {
  const sources = input.collection.sources.filter(
    (source) => source.watch && source.watchEmbeddingIdentity,
  );
  if (sources.length === 0) return async () => {};
  const expected = sources[0]!.watchEmbeddingIdentity!;
  if (sources.some((source) => source.watchEmbeddingIdentity !== expected))
    throw new Error(REAUTHORIZE);
  const validate = async () => {
    input.signal.throwIfAborted();
    const latest = await input.store.readConfig();
    if (
      JSON.stringify(latest.embedding) !== JSON.stringify(input.config.embedding) ||
      JSON.stringify(latest.collections.find((entry) => entry.id === input.collection.id)) !==
        JSON.stringify(input.collection) ||
      (await input.identity(latest)) !== expected
    )
      throw new Error(REAUTHORIZE);
    input.signal.throwIfAborted();
  };
  await validate();
  const provider = await input.provider(input.config);
  if (!provider || provider.identity !== expected) throw new Error(REAUTHORIZE);
  const guarded: KnowledgeEmbeddingProvider = {
    identity: expected,
    async embed(texts, signal) {
      await validate();
      const vectors = await provider.embed(texts, signal);
      await validate();
      return vectors;
    },
  };
  const files = input.index.files.filter((file) =>
    sources.some((source) => knowledgeSourceIncludes(source, file.path)),
  );
  const error = await embedKnowledgeMissing(files, guarded, input.signal);
  if (error) throw new Error(`Automatic embeddings failed; previous snapshot retained. ${error}`);
  await validate();
  return validate;
}
