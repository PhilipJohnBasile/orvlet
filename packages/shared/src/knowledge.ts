import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

// Knowledge collections (specs/knowledge-collections.md): shared types for the Local Host service,
// the settings page and the agent → Host `interaction/searchKnowledge` reverse request.

export const KNOWLEDGE_NAME_MAX_CHARS = 80;
export const KNOWLEDGE_DESCRIPTION_MAX_CHARS = 500;
export const KNOWLEDGE_MAX_SOURCES = 50;
export const KNOWLEDGE_QUERY_MAX_CHARS = 500;
export const KNOWLEDGE_COLLECTION_ARGUMENT_MAX_CHARS = 200;
export const KNOWLEDGE_SEARCH_DEFAULT_LIMIT = 6;
export const KNOWLEDGE_SEARCH_MAX_LIMIT = 20;
/** Longest snippet text returned for one result. */
export const KNOWLEDGE_RESULT_TEXT_MAX_CHARS = 1_600;
/** Credential store key of the embeddings endpoint's API key (write-only for the renderer). */
export const KNOWLEDGE_EMBEDDINGS_CREDENTIAL_PREFIX = "knowledge-embeddings:";
export const KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY = `${KNOWLEDGE_EMBEDDINGS_CREDENTIAL_PREFIX}default`;
/** Environment variable Main uses to hand the PDF helper's path to the Host. */
export const PDF_TEXT_HELPER_PATH_ENV = "ORVLET_PDF_TEXT_HELPER_PATH";
/** Environment variable Main uses to hand the cosine top-k helper's path to the Host (specs/native-cosine-topk-row2836.md). */
export const NATIVE_COSINE_HELPER_PATH_ENV = "ORVLET_COSINE_TOPK_HELPER_PATH";
/** Environment variable Main uses to hand the NaturalLanguage helper's path to the Host (specs/natural-language-fallback.md). */
export const NATURAL_LANGUAGE_HELPER_PATH_ENV = "ORVLET_NATURAL_LANGUAGE_HELPER_PATH";

export type KnowledgeScope = "workspace" | "global";

export interface KnowledgeWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Set for a runtime of a remote session; such a workspace is remote whatever its path or identity. */
  remoteSessionId?: string;
}

export type KnowledgeSourceKind = "folder" | "file";

export interface KnowledgeSourceView {
  path: string;
  kind: KnowledgeSourceKind;
  /** False when the path no longer exists. */
  exists: boolean;
  /** Explicit opt-in; omitted in older stored sources means false. */
  watch?: boolean;
  watchStatus?: KnowledgeWatchStatus;
  /** Exact provider identity separately authorized for automatic embeddings; absent is keyword-only. */
  watchEmbeddingIdentity?: string;
  /** Last successful index refresh of this source, not another source in its collection. */
  lastRefreshedAt?: number;
}

export interface KnowledgeWatchStatus {
  state: "starting" | "watching" | "pending" | "other-window" | "error";
  lastEventAt?: number;
  error?: string;
  /** Status projected by the lease owner in another Local Host window. */
  remoteOwner?: boolean;
}

export const knowledgeSourceWatchRequestSchema = z.strictObject({
  workspace: z.strictObject({
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().max(4096).optional(),
    remoteSessionId: z.string().max(256).optional(),
  }).nullable(),
  id: z.string().regex(/^kc_[A-Za-z0-9-]{8,64}$/u),
  path: z.string().min(1).max(4096),
  enabled: z.boolean(),
  embeddingIdentity: z.string().min(1).max(4096).nullable().optional(),
});
export type KnowledgeSourceWatchRequest = z.infer<typeof knowledgeSourceWatchRequestSchema>;

export type KnowledgeIndexState = "not-indexed" | "queued" | "indexing" | "indexed" | "failed";

export interface KnowledgeSkippedFile {
  path: string;
  reason: string;
}

export interface KnowledgeCollectionView {
  id: string;
  name: string;
  description: string;
  scope: KnowledgeScope;
  /** The owning workspace key for `workspace` collections. */
  workspaceKey?: string;
  /** Opt-in: expose this collection via `orvlet mcp serve --collection <id>` (off by default). */
  exposeAsScopedMcp?: boolean;
  sources: KnowledgeSourceView[];
  state: KnowledgeIndexState;
  /** While indexing: files looked at so far and files found. */
  progress?: { processedFiles: number; totalFiles: number };
  error?: string;
  embeddingError?: string;
  lastIndexedAt?: number;
  stats: {
    files: number;
    chunks: number;
    embeddedChunks: number;
    skipped: number;
    pdfPages: number;
    ocrPages: number;
  };
  /** At most 200 skipped files with their reasons. */
  skipped: KnowledgeSkippedFile[];
  limitReached?: boolean;
}

export type KnowledgeEmbeddingProviderKind = "openai-compatible" | "orvlet-engine";

/** The embeddings choice `setEmbeddingConfig` accepts; null turns embeddings off. */
export type KnowledgeEmbeddingConfigInput = { baseUrl: string; model: string } | { provider: "orvlet-engine" };

export interface KnowledgeEmbeddingView {
  configured: boolean;
  /** The current exact provider/model identity offered for explicit watch consent. */
  identity?: string;
  provider?: KnowledgeEmbeddingProviderKind;
  baseUrl?: string;
  /** The endpoint's model, or the Model library encoder chosen for the Orvlet Engine. */
  model?: string;
  hasApiKey: boolean;
  /** True when the endpoint is on this Mac or the local network (no key needed). */
  localEndpoint?: boolean;
  /** Whether this Host can embed with the Orvlet Engine (desktop Local Host only). */
  engineAvailable?: boolean;
  /** Why the configured provider cannot embed right now (for example no encoder chosen). */
  problem?: string;
}

export interface KnowledgeListing {
  collections: KnowledgeCollectionView[];
  embedding: KnowledgeEmbeddingView;
  /** Workspace the listing was made for; null when only global collections are shown. */
  workspaceKey: string | null;
  /** Set when the workspace is remote: only global collections are listed and none can be created for it. */
  remoteWorkspace?: boolean;
  /** Set when the collections file is unreadable; changes are refused until it is fixed. */
  storeError?: string;
}

export interface KnowledgeCollectionsChange {
  collectionId?: string;
  /** `mac-sources`: a Mac source was enrolled, refreshed or revoked (specs/knowledge-mac-sources.md). */
  kind: "created" | "updated" | "deleted" | "progress" | "embedding" | "mac-sources";
}

export interface KnowledgeSearchResult {
  /** Index identity of the retrieved passage; absent on legacy Hosts. */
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
  /** Where the passage came from and its source date (specs/knowledge-mac-sources.md). */
  source?: KnowledgePassageSource;
}

// ---- Mac sources: Notes, Mail and Calendar on this Mac (specs/knowledge-mac-sources.md) ----

export const KNOWLEDGE_MAC_SOURCE_KINDS = ["notes", "mail", "calendar"] as const;
export type KnowledgeMacSourceKind = (typeof KNOWLEDGE_MAC_SOURCE_KINDS)[number];
export type KnowledgePassageSourceKind = "file" | KnowledgeMacSourceKind;

/** The source of one passage: a file (with its modification time) or an item of a Mac source. */
export interface KnowledgePassageSource {
  kind: KnowledgePassageSourceKind;
  /** Note title, mail subject or event title; absent for files. */
  title?: string;
  /** ISO 8601 date of the source: modified (files, notes), received (mail) or start (events). */
  date?: string;
  dateKind?: "modified" | "received" | "starts";
  /** Folder (notes), sender (mail) or calendar name (events). */
  detail?: string;
}

/** Passages of one search that describe the same subject but disagree or differ in date. */
export interface KnowledgeEvidenceConflict {
  subject: string;
  /** 1-based positions in `results`. */
  results: number[];
  /** 1-based position of the passage with the newest source date. */
  newest: number;
  /** Figures or dates that differ between the passages, quoted from them. */
  differences: string[];
}

export type KnowledgeMacSourceState = "not-enrolled" | "connector-off" | "needs-refresh" | "queued" | "refreshing" | "ready" | "failed";

export interface KnowledgeMacSourceView {
  kind: KnowledgeMacSourceKind;
  label: string;
  /** What a refresh reads, for example "The 50 most recent notes". */
  scope: string;
  /** The connector is on in Settings → Connectors. */
  connectorEnabled: boolean;
  enrolled: boolean;
  enrolledAt?: number;
  state: KnowledgeMacSourceState;
  items: number;
  refreshedAt?: number;
  error?: string;
}

export interface KnowledgeMacSourcesListing {
  available: boolean;
  /** Why Mac sources cannot be used here (not macOS, remote project, no helper). */
  unavailableReason?: string;
  sources: KnowledgeMacSourceView[];
}

export type KnowledgeSearchMethod = "bm25" | "hybrid" | "vector";

/** Per-project search settings (specs/knowledge-collections.md, "Per-project search settings"). */
export type KnowledgeRetrievalMode = "hybrid" | "keyword" | "vector";

export type KnowledgeDistanceMetric = "cosine" | "dot" | "euclidean";

export const knowledgeRetrievalSettingsSchema = z.strictObject({
  topN: z.number().int().min(1).max(KNOWLEDGE_SEARCH_MAX_LIMIT),
  minSimilarity: z.number().min(0).max(1),
  mode: z.enum(["hybrid", "keyword", "vector"]),
  metric: z.enum(["cosine", "dot", "euclidean"]).default("cosine"),
  /** This project's model of the OpenAI-compatible endpoint; absent means the app's model. */
  embeddingModel: z.string().trim().min(1).max(200).optional(),
});

export type KnowledgeRetrievalSettings = z.infer<typeof knowledgeRetrievalSettingsSchema>;

export const DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS: KnowledgeRetrievalSettings = {
  topN: KNOWLEDGE_SEARCH_DEFAULT_LIMIT,
  minSimilarity: 0,
  mode: "hybrid",
  metric: "cosine",
};

export interface KnowledgeSearchResponse {
  method: KnowledgeSearchMethod;
  collections: { id: string; name: string }[];
  results: KnowledgeSearchResult[];
  /** Why vectors were not used although embeddings are configured. */
  embeddingNote?: string;
  /** Results that describe the same subject with different dates or figures. */
  conflicts?: KnowledgeEvidenceConflict[];
  /** Mac sources searched together with the collections (specs/knowledge-mac-sources.md). */
  macSources?: KnowledgeMacSourceKind[];
}

export interface KnowledgeSearchRequest {
  workspace: KnowledgeWorkspaceRef | null;
  query: string;
  collection?: string;
  limit?: number;
}

// ---- Protocol: agent → owning Host ----

const knowledgeSearchResultSchema = z
  .object({
    evidence: z.strictObject({ sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u), chunkOrdinal: z.number().int().positive().max(100_000), indexRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).optional(),
    collectionId: z.string().min(1),
    collectionName: z.string(),
    path: z.string().min(1),
    page: z.number().int().positive().optional(),
    startLine: z.number().int().nonnegative(),
    endLine: z.number().int().nonnegative(),
    heading: z.string().optional(),
    score: z.number(),
    text: z.string().max(KNOWLEDGE_RESULT_TEXT_MAX_CHARS + 16),
    source: z
      .strictObject({
        kind: z.enum(["file", ...KNOWLEDGE_MAC_SOURCE_KINDS]),
        title: z.string().max(1_000).optional(),
        date: z.string().max(64).optional(),
        dateKind: z.enum(["modified", "received", "starts"]).optional(),
        detail: z.string().max(1_000).optional(),
      })
      .optional(),
  })
  .strict();
const knowledgeEvidenceConflictSchema = z.strictObject({
  subject: z.string().max(1_000),
  results: z.array(z.number().int().positive().max(KNOWLEDGE_SEARCH_MAX_LIMIT)).min(2).max(KNOWLEDGE_SEARCH_MAX_LIMIT),
  newest: z.number().int().positive().max(KNOWLEDGE_SEARCH_MAX_LIMIT),
  differences: z.array(z.string().max(1_000)).max(20),
});

export const orvletKnowledgeSearchRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    query: z.string().trim().min(1).max(KNOWLEDGE_QUERY_MAX_CHARS),
    collection: z.string().trim().min(1).max(KNOWLEDGE_COLLECTION_ARGUMENT_MAX_CHARS).optional(),
    limit: z.number().int().min(1).max(KNOWLEDGE_SEARCH_MAX_LIMIT),
  })
  .strict();
export type OrvletKnowledgeSearchRequestParams = z.infer<typeof orvletKnowledgeSearchRequestParamsSchema>;

export const orvletKnowledgeSearchResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      method: z.enum(["bm25", "hybrid", "vector"]),
      collections: z.array(z.object({ id: z.string(), name: z.string() }).strict()).max(500),
      results: z.array(knowledgeSearchResultSchema).max(KNOWLEDGE_SEARCH_MAX_LIMIT),
      embeddingNote: z.string().optional(),
      conflicts: z.array(knowledgeEvidenceConflictSchema).max(KNOWLEDGE_SEARCH_MAX_LIMIT).optional(),
      macSources: z.array(z.enum(KNOWLEDGE_MAC_SOURCE_KINDS)).max(3).optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletKnowledgeSearchResponse = z.infer<typeof orvletKnowledgeSearchResponseSchema>;

/** Texts per `interaction/embedTexts` request and characters per text (specs/agent-memory.md). */
export const EMBED_TEXTS_MAX_TEXTS = 32;
export const EMBED_TEXTS_MAX_CHARS = 8_000;

/**
 * What the texts are for (specs/memory-auto-recall.md, "Query and document forms"): the Host adds
 * the chosen model family's documented query or passage instruction.
 */
export const orvletEmbedTextsPurposeSchema = z.enum(["query", "document"]);
export type OrvletEmbedTextsPurpose = z.infer<typeof orvletEmbedTextsPurposeSchema>;

/** Encode texts with the knowledge encoder, only when it runs on this Mac (agent → owning Host). */
export const orvletEmbedTextsRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    workspace: orvletWorkspaceRefSchema,
    texts: z.array(z.string().max(EMBED_TEXTS_MAX_CHARS)).min(1).max(EMBED_TEXTS_MAX_TEXTS),
    purpose: orvletEmbedTextsPurposeSchema.optional(),
  })
  .strict();
export type OrvletEmbedTextsRequestParams = z.infer<typeof orvletEmbedTextsRequestParamsSchema>;

/**
 * Agent → Host notification: the agent gave up on this `interaction/embedTexts` request (deadline or
 * Stop); the Host aborts the encoder request and sends no answer (specs/memory-auto-recall.md).
 */
export const orvletEmbedTextsCancelledSchema = orvletEmbedTextsRequestParamsSchema
  .pick({ requestId: true, sessionId: true, workspace: true })
  .strict();
export type OrvletEmbedTextsCancelled = z.infer<typeof orvletEmbedTextsCancelledSchema>;

export const orvletEmbedTextsResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      /** Names the encoder; vectors of another identity are not comparable. */
      identity: z.string().min(1),
      vectors: z.array(z.array(z.number())).max(EMBED_TEXTS_MAX_TEXTS),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(["notConfigured", "notLocal", "failed"]),
      errorMessage: z.string(),
    })
    .strict(),
]);
export type OrvletEmbedTextsResponse = z.infer<typeof orvletEmbedTextsResponseSchema>;

/** The most text a `knowledge://` read returns (specs/internal-references.md). */
export const KNOWLEDGE_DOCUMENT_READ_MAX_CHARS = 200_000;

/** Read one indexed document through `knowledge://<collection>/<path>` (agent → owning Host). */
export const orvletKnowledgeDocumentRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    collection: z.string().trim().min(1).max(KNOWLEDGE_COLLECTION_ARGUMENT_MAX_CHARS),
    path: z.string().min(1).max(4_096),
  })
  .strict();
export type OrvletKnowledgeDocumentRequestParams = z.infer<typeof orvletKnowledgeDocumentRequestParamsSchema>;

export interface KnowledgeDocumentReadResult {
  collectionId: string;
  collectionName: string;
  path: string;
  text: string;
  truncated: boolean;
}

export const orvletKnowledgeDocumentResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      collectionId: z.string().min(1),
      collectionName: z.string(),
      path: z.string().min(1),
      text: z.string().max(KNOWLEDGE_DOCUMENT_READ_MAX_CHARS + 64),
      truncated: z.boolean(),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletKnowledgeDocumentResponse = z.infer<typeof orvletKnowledgeDocumentResponseSchema>;

/** `lines A–B` or `page P, lines A–B`, used by citations in the tool and the settings page. */
export function formatKnowledgeLocation(result: Pick<KnowledgeSearchResult, "page" | "startLine" | "endLine">): string {
  const lines = result.startLine === result.endLine ? `line ${result.startLine}` : `lines ${result.startLine}–${result.endLine}`;
  return result.page === undefined ? lines : `page ${result.page}, ${lines}`;
}
