// MemoryRecall by meaning (specs/agent-memory.md, "Hybrid ranking with embeddings"): the knowledge
// encoder encodes memory texts for an agent only when it runs on this Mac, so memory text never goes
// to a remote endpoint the user chose for documents. The Host knows the chosen model, so it adds the
// model family's documented query/passage instruction for the request's purpose
// (specs/memory-auto-recall.md, "Query and document forms").
import type { OrvletEmbedTextsPurpose, OrvletEmbedTextsResponse } from "@orvlet/shared";
import {
  isEngineEmbeddingSetting,
  isLoopbackEmbeddingEndpoint,
  type KnowledgeEmbeddingProvider,
  type KnowledgeEmbeddingSetting,
} from "./knowledgeEmbeddings.js";

const NOT_CONFIGURED = "No embeddings are chosen on this Mac.";
/** Marks vectors made with a purpose instruction; they are never compared with plain ones. */
export const EMBED_PURPOSE_IDENTITY_SUFFIX = "|purpose-v1";
const SEARCH_QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: ";

interface PurposePrefixes {
  query: string;
  document: string;
}

/** Families whose model cards document a query or passage instruction; matched on the model name. */
const PURPOSE_FAMILIES: ReadonlyArray<{ matches: (model: string) => boolean; prefixes: PurposePrefixes }> = [
  {
    // e5-small/base/large and multilingual-e5-*; e5-mistral uses a different, task-specific format.
    matches: (model) => /(^|[^a-z0-9])e5([^a-z0-9]|$)/u.test(model) && !model.includes("e5-mistral"),
    prefixes: { query: "query: ", document: "passage: " },
  },
  { matches: (model) => model.includes("nomic-embed"), prefixes: { query: "search_query: ", document: "search_document: " } },
  // BGE English v1/v1.5; bge-m3 needs no instruction.
  { matches: (model) => /bge-(small|base|large)-en/u.test(model), prefixes: { query: SEARCH_QUERY_INSTRUCTION, document: "" } },
  { matches: (model) => model.includes("mxbai-embed-large"), prefixes: { query: SEARCH_QUERY_INSTRUCTION, document: "" } },
];

/**
 * The model name of a provider identity (`openai-compatible|<url>|<model>`,
 * `orvlet-engine|<model>|<native identity>`).
 */
function identityModel(identity: string): string {
  const parts = identity.split("|");
  return ((parts[0] === "orvlet-engine" ? parts[1] : parts.at(-1)) ?? "").trim().toLowerCase();
}

export function embeddingPurposePrefixes(identity: string): PurposePrefixes | undefined {
  const model = identityModel(identity);
  return model ? PURPOSE_FAMILIES.find((family) => family.matches(model))?.prefixes : undefined;
}

export type KnowledgeAgentEmbedding = {
  /** MemoryRecall by meaning (specs/agent-memory.md): the knowledge encoder, on this Mac only. */
  embedForAgent(request: {
    texts: readonly string[];
    purpose?: OrvletEmbedTextsPurpose;
    signal?: AbortSignal;
  }): Promise<OrvletEmbedTextsResponse>;
};

export async function embedTextsForAgent(
  setting: KnowledgeEmbeddingSetting | undefined,
  embedder: () => Promise<KnowledgeEmbeddingProvider | undefined>,
  request: { texts: readonly string[]; purpose?: OrvletEmbedTextsPurpose; signal?: AbortSignal },
): Promise<OrvletEmbedTextsResponse> {
  if (!setting) return { ok: false, reason: "notConfigured", errorMessage: NOT_CONFIGURED };
  if (!isEngineEmbeddingSetting(setting) && !isLoopbackEmbeddingEndpoint(setting.baseUrl)) {
    return {
      ok: false,
      reason: "notLocal",
      errorMessage: "The chosen embeddings endpoint is not on this Mac; memory text is not sent to it.",
    };
  }
  try {
    const provider = await embedder();
    if (!provider) return { ok: false, reason: "notConfigured", errorMessage: NOT_CONFIGURED };
    const prefixes = request.purpose ? embeddingPurposePrefixes(provider.identity) : undefined;
    const prefix = prefixes && request.purpose ? prefixes[request.purpose] : "";
    const texts = prefix ? request.texts.map((text) => `${prefix}${text}`) : request.texts;
    const vectors = await provider.embed(texts, request.signal);
    return {
      ok: true,
      identity: prefixes ? `${provider.identity}${EMBED_PURPOSE_IDENTITY_SUFFIX}` : provider.identity,
      vectors: vectors.map((vector) => Array.from(vector)),
    };
  } catch (error) {
    return { ok: false, reason: "failed", errorMessage: error instanceof Error ? error.message : String(error) };
  }
}
