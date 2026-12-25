// Knowledge collections on the Local Host (specs/knowledge-collections.md).
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type KnowledgeCollectionsChange,
  type KnowledgeCollectionView,
  type KnowledgeEmbeddingConfigInput,
  type KnowledgeEmbeddingView,
  type KnowledgeListing,
  type KnowledgeMacSourceKind,
  type KnowledgeMacSourcesListing,
  type KnowledgeRetrievalSettings,
  type KnowledgeInspectionRequest,
  type KnowledgeInspectionResponse,
  type KnowledgeWorkbenchRequest,
  type KnowledgeWorkbenchResponse,
  type KnowledgeScope,
  type KnowledgeSourceWatchRequest,
  type KnowledgeSearchRequest,
  type KnowledgeSearchResponse,
  type KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { VerifiedCitationResult } from "@orvlet/shared/knowledge-rag-mcp";
import type { LinkImportResult } from "./knowledgeLinkImport.js";

export type { LinkImportResult } from "./knowledgeLinkImport.js";

/** Most links one import takes (specs/knowledge-link-import.md). */
export const KNOWLEDGE_LINK_IMPORT_MAX_URLS = 50;

export interface IKnowledgeService {
  /** Collections visible from `workspace` (its own and global ones); global only when it is null. */
  listCollections(request: { workspace: KnowledgeWorkspaceRef | null }): Promise<KnowledgeListing>;
  /** Bounded, revision-fenced inspection of the last completed index; never reads source files. */
  inspect(request: KnowledgeInspectionRequest): Promise<KnowledgeInspectionResponse>;
  /** Deterministically verifies PDF/slide page citations in text against one collection's completed index (specs/hybrid-document-rag.md). */
  verifyCitations?(request: {
    collectionId: string;
    text: string;
  }): Promise<{ indexed: boolean; results: VerifiedCitationResult[] }>;
  /** Compares chunking recipes on this collection's own indexed files with the user's questions; read-only, keyword ranking, nothing is indexed or saved. */
  compareRecipes(request: KnowledgeWorkbenchRequest): Promise<KnowledgeWorkbenchResponse>;
  createCollection(request: {
    workspace: KnowledgeWorkspaceRef | null;
    name: string;
    description: string;
    scope: KnowledgeScope;
    exposeAsScopedMcp?: boolean;
  }): Promise<KnowledgeCollectionView>;
  updateCollection(request: {
    id: string;
    name?: string;
    description?: string;
    exposeAsScopedMcp?: boolean;
  }): Promise<KnowledgeCollectionView>;
  /** Removes the collection and its index; the source files are never touched. */
  deleteCollection(request: { id: string }): Promise<void>;
  /** Adds absolute folder or file paths and starts indexing. */
  addSources(request: { id: string; paths: string[] }): Promise<KnowledgeCollectionView>;
  removeSource(request: { id: string; path: string }): Promise<KnowledgeCollectionView>;
  /** Opt-in local keyword refresh. No automatic embeddings or network requests. */
  setSourceWatch(request: KnowledgeSourceWatchRequest): Promise<KnowledgeCollectionView>;
  /**
   * Imports a list of http(s) links into the collection (row 2380, specs/knowledge-link-import.md): HTML pages, PDFs and supported
   * files are fetched over the Host's network transport, saved into the collection's links folder, which becomes one of its sources,
   * and indexed. Every link reports its own result; a failed link never stops the rest. Runs only when the user asks.
   */
  importLinks(request: { id: string; urls: string[] }): Promise<{ results: LinkImportResult[]; collection: KnowledgeCollectionView }>;
  /** Starts an incremental index run (or marks the running one to run again). */
  reindex(request: { id: string }): Promise<KnowledgeCollectionView>;
  /** The same search the agent's KnowledgeSearch tool runs. */
  search(request: KnowledgeSearchRequest): Promise<KnowledgeSearchResponse>;
  /**
   * `search_knowledge` for other apps (specs/mcp-server-mode.md): global collections plus those of
   * the given local workspaces (the projects open in the asking window); remote identities are dropped.
   */
  searchForMcpBridge(request: { workspaces: KnowledgeWorkspaceRef[]; query: string; limit?: number }): Promise<KnowledgeSearchResponse>;
  /** The project's search settings (top N, minimum similarity, mode); the defaults without a local project. */
  getRetrievalSettings(request: { workspace: KnowledgeWorkspaceRef | null }): Promise<KnowledgeRetrievalSettings>;
  /** Saves the local project's search settings; remote projects are refused. */
  setRetrievalSettings(request: { workspace: KnowledgeWorkspaceRef; settings: KnowledgeRetrievalSettings }): Promise<KnowledgeRetrievalSettings>;
  /** Sets the OpenAI-compatible endpoint or the Orvlet Engine as the embeddings provider, or clears it. */
  setEmbeddingConfig(request: { config: KnowledgeEmbeddingConfigInput | null }): Promise<KnowledgeEmbeddingView>;
  /** Saves (or with null removes) the endpoint's API key in the credential store; it is never read back. */
  setEmbeddingApiKey(request: { apiKey: string | null }): Promise<KnowledgeEmbeddingView>;
  /**
   * Mac sources (specs/knowledge-mac-sources.md): Notes, Mail and Calendar on this Mac, read with
   * the connectors' existing grants. Enrolment and revocation are per source; a revoked source's
   * index is deleted and its passages are never returned again.
   */
  listMacSources(request: { workspace: KnowledgeWorkspaceRef | null }): Promise<KnowledgeMacSourcesListing>;
  enrollMacSource(request: { workspace: KnowledgeWorkspaceRef | null; kind: KnowledgeMacSourceKind }): Promise<KnowledgeMacSourcesListing>;
  refreshMacSource(request: { workspace: KnowledgeWorkspaceRef | null; kind: KnowledgeMacSourceKind }): Promise<KnowledgeMacSourcesListing>;
  revokeMacSource(request: { workspace: KnowledgeWorkspaceRef | null; kind: KnowledgeMacSourceKind }): Promise<KnowledgeMacSourcesListing>;
  readonly onDidChangeCollections: Event<KnowledgeCollectionsChange>;
}

export const IKnowledgeService = createServiceDescriptor<IKnowledgeService>(ServiceChannels.Knowledge);
