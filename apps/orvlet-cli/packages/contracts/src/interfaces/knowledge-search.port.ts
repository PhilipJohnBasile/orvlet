// KnowledgeSearch (specs/knowledge-collections.md). The protocol host implements this port per
// session by asking the owning Host, which searches only collections visible from this runtime's
// own workspace.

export interface KnowledgeSearchPortResult {
  evidence?: { sourceSha256: string; chunkOrdinal: number; indexRevision?: string };
  collectionId: string;
  collectionName: string;
  path: string;
  page?: number;
  startLine: number;
  endLine: number;
  heading?: string;
  score: number;
  text: string;
  /** Source kind and date (specs/knowledge-mac-sources.md). */
  source?: {
    kind: "file" | "notes" | "mail" | "calendar";
    title?: string;
    date?: string;
    dateKind?: "modified" | "received" | "starts";
    detail?: string;
  };
}

export interface KnowledgeSearchPortConflict {
  subject: string;
  results: number[];
  newest: number;
  differences: string[];
}

export interface KnowledgeSearchPortResponse {
  method: "bm25" | "hybrid" | "vector";
  collections: { id: string; name: string }[];
  results: KnowledgeSearchPortResult[];
  embeddingNote?: string;
  conflicts?: KnowledgeSearchPortConflict[];
  macSources?: Array<"notes" | "mail" | "calendar">;
}

/** Thrown when the Host does not offer knowledge search, so the tool can say so instead of failing. */
export class KnowledgeSearchUnavailableError extends Error {
  constructor(message = "Knowledge search is not available on this Orvlet host.") {
    super(message);
    this.name = "KnowledgeSearchUnavailableError";
  }
}

/** One indexed document read through `knowledge://` (specs/internal-references.md). */
export interface KnowledgeDocumentPortResult {
  collectionId: string;
  collectionName: string;
  path: string;
  text: string;
  truncated: boolean;
}

/** Vectors from the Host's knowledge encoder, only when it runs on this Mac (specs/agent-memory.md). */
export type KnowledgeEmbedResult =
  | { ok: true; identity: string; vectors: number[][] }
  | { ok: false; reason: "notConfigured" | "notLocal" | "failed" | "unsupported"; errorMessage: string };

/**
 * What the texts are for (specs/memory-auto-recall.md, "Query and document forms"): the Host adds
 * the chosen model family's query or passage instruction where the model documents one.
 */
export type KnowledgeEmbedPurpose = "query" | "document";

export interface KnowledgeSearchPort {
  /**
   * Encodes at most 32 texts; older Hosts answer `unsupported`. Aborting `abortSignal` also asks
   * the Host to stop the encoder request.
   */
  embed?(input: {
    sessionId: string;
    texts: readonly string[];
    purpose?: KnowledgeEmbedPurpose;
    abortSignal?: AbortSignal;
  }): Promise<KnowledgeEmbedResult>;
  search(input: {
    sessionId: string;
    query: string;
    collection?: string;
    limit: number;
    abortSignal?: AbortSignal;
  }): Promise<KnowledgeSearchPortResponse>;
  /** Reads one document of a visible collection; absent on hosts without the feature. */
  readDocument?(input: {
    sessionId: string;
    collection: string;
    path: string;
    abortSignal?: AbortSignal;
  }): Promise<KnowledgeDocumentPortResult>;
}
