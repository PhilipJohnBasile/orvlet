// The knowledge service's embeddings choice (specs/knowledge-collections.md, "Embeddings"): which
// provider the stored setting names, its identity, the Settings view and validation of a new choice.
// The service stays the single owner of the setting; this module only interprets it.
import { KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY, type KnowledgeEmbeddingView } from "@orvlet/shared";
import {
  buildKnowledgeEmbeddingView,
  createOpenAiCompatibleEmbeddingProvider,
  createOrvletEngineEmbeddingProvider,
  isEngineEmbeddingSetting,
  KNOWLEDGE_ENGINE_UNAVAILABLE,
  parseKnowledgeEmbeddingConfig,
  type KnowledgeEmbeddingConfig,
  type KnowledgeEmbeddingProvider,
  type KnowledgeEmbeddingSetting,
  type KnowledgeEngineEmbeddingAccess,
} from "./knowledgeEmbeddings.js";
import {
  createKnowledgeEngineIdentityObservations,
  createMemoryEngineIdentityObservations,
  type KnowledgeEngineIdentityObservations,
} from "./knowledgeEngineIdentity.js";
import { KnowledgeRequestError } from "./knowledgeModel.js";

export interface KnowledgeEmbeddingChoiceOptions {
  credentials: { load(key: string): Promise<string | null> };
  fetch: typeof fetch;
  createEmbedder?: (config: KnowledgeEmbeddingConfig, apiKey: string | null) => KnowledgeEmbeddingProvider;
  orvletEngine?: KnowledgeEngineEmbeddingAccess;
  /** Native identities observed per engine encoder (tests); otherwise kept in this directory. */
  engineIdentities?: KnowledgeEngineIdentityObservations;
  /** The knowledge directory that keeps them across restarts; without it they last for the process. */
  engineIdentityDirectory?: string;
}

export function createKnowledgeEmbeddingChoice(options: KnowledgeEmbeddingChoiceOptions) {
  const createEmbedder =
    options.createEmbedder ??
    ((config: KnowledgeEmbeddingConfig, apiKey: string | null) =>
      createOpenAiCompatibleEmbeddingProvider({ config, apiKey, fetch: options.fetch }));
  const engineIdentities =
    options.engineIdentities ??
    (options.engineIdentityDirectory
      ? createKnowledgeEngineIdentityObservations(options.engineIdentityDirectory)
      : createMemoryEngineIdentityObservations());

  /** The Model library's encoder for the engine; reading it never starts the engine. */
  async function chosenEngineModel(): Promise<string | null> {
    if (!options.orvletEngine) return null;
    return (await options.orvletEngine.chosenModel().catch(() => null))?.trim() || null;
  }

  /** The provider for the stored choice; the API key is loaded only when it will be used. */
  async function embedderFor(embedding: KnowledgeEmbeddingSetting, withKey: boolean): Promise<KnowledgeEmbeddingProvider> {
    if (isEngineEmbeddingSetting(embedding)) {
      const model = await chosenEngineModel();
      const observedIdentity = model ? await engineIdentities.get(model).catch(() => undefined) : undefined;
      return createOrvletEngineEmbeddingProvider({
        model,
        engine: options.orvletEngine,
        ...(observedIdentity ? { observedIdentity } : {}),
        observe: (observedModel, identity) => engineIdentities.record(observedModel, identity),
      });
    }
    const apiKey = withKey ? await options.credentials.load(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY).catch(() => null) : null;
    return createEmbedder(embedding, apiKey);
  }

  return {
    /** The embedder for indexing and search; undefined without a choice. */
    current: (embedding: KnowledgeEmbeddingSetting | undefined) =>
      embedding ? embedderFor(embedding, true) : Promise.resolve(undefined),

    /** The identity stored vectors must carry to be used; never loads a key or starts the engine. */
    identity: async (embedding: KnowledgeEmbeddingSetting | undefined) =>
      embedding ? (await embedderFor(embedding, false)).identity : undefined,

    async view(embedding: KnowledgeEmbeddingSetting | undefined): Promise<KnowledgeEmbeddingView> {
      const hasApiKey = Boolean(await options.credentials.load(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY).catch(() => null));
      return buildKnowledgeEmbeddingView(embedding, hasApiKey, {
        available: Boolean(options.orvletEngine),
        chosenModel: isEngineEmbeddingSetting(embedding) ? await chosenEngineModel() : null,
      });
    },

    /** Validates a choice from Settings; the engine is refused on a host without one. */
    parse(input: unknown): KnowledgeEmbeddingSetting | undefined {
      if (!input) return undefined;
      if (typeof input === "object" && (input as { provider?: unknown }).provider === "orvlet-engine") {
        // Fail closed instead of storing a choice that cannot work on this host.
        if (!options.orvletEngine) throw new KnowledgeRequestError(KNOWLEDGE_ENGINE_UNAVAILABLE);
        return { provider: "orvlet-engine" };
      }
      try {
        return parseKnowledgeEmbeddingConfig(input as { baseUrl: unknown; model: unknown });
      } catch (error) {
        throw new KnowledgeRequestError(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/**
 * The stored choice for the code map (specs/code-map.md, "Hybrid code search"): the same provider as
 * knowledge collections. `identity` never loads a key or starts the engine; a choice with a problem
 * (no engine model) has no identity.
 */
export type CodeMapEmbeddingAccess = {
  identity(): Promise<string | undefined>;
  current(): Promise<KnowledgeEmbeddingProvider | undefined>;
};

export function codeMapEmbeddingAccess(
  readConfig: () => Promise<{ embedding?: KnowledgeEmbeddingSetting | undefined }>,
  embedding: ReturnType<typeof createKnowledgeEmbeddingChoice>,
): CodeMapEmbeddingAccess {
  const setting = async () => (await readConfig().catch(() => undefined))?.embedding;
  return {
    async identity(): Promise<string | undefined> {
      const chosen = await setting();
      if (!chosen || (await embedding.view(chosen)).problem) return undefined;
      return embedding.identity(chosen);
    },
    async current(): Promise<KnowledgeEmbeddingProvider | undefined> {
      return embedding.current(await setting());
    },
  };
}
