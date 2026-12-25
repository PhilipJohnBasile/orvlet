// Mac sources inside the knowledge service (specs/knowledge-mac-sources.md): the pseudo collections a
// local search adds, the revocation fence applied after ranking, the conflict report, and the
// enrolment requests of IKnowledgeService. The knowledge service stays the single owner.
import {
  KNOWLEDGE_MAC_SOURCE_KINDS,
  type KnowledgeMacSourceKind,
  type KnowledgeMacSourcesListing,
  type KnowledgeRetrievalSettings,
  type KnowledgeSearchResponse,
  type KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import type { KnowledgeEmbeddingProvider } from "./knowledgeEmbeddings.js";
import { detectKnowledgeConflicts } from "./knowledgeEvidenceConflicts.js";
import { MAC_SOURCE_LABELS, macSourceCollectionId, macSourceKindOfCollection, type KnowledgeMacSources, type MacSearchSnapshot } from "./knowledgeMacSources.js";
import { KnowledgeRequestError, resolveKnowledgeWorkspace, type ResolvedKnowledgeWorkspace } from "./knowledgeModel.js";
import { searchKnowledgeCollections, type KnowledgeCollectionIdentity, type KnowledgeSearchEntry } from "./knowledgeSearch.js";
import type { StoredKnowledgeConfig } from "./knowledgeStore.js";

export interface KnowledgeSearchRunDeps {
  visible(workspace: ResolvedKnowledgeWorkspace | null | readonly ResolvedKnowledgeWorkspace[]): Promise<{ config: StoredKnowledgeConfig; collections: readonly KnowledgeCollectionIdentity[] }>;
  retrieval(key: string | null): Promise<KnowledgeRetrievalSettings>;
  loadEntries(collectionId: string): Promise<readonly KnowledgeSearchEntry[] | undefined>;
  embedder(config: StoredKnowledgeConfig, key: string | null): Promise<KnowledgeEmbeddingProvider | undefined>;
  macSnapshot(): Promise<MacSearchSnapshot>;
}

/**
 * One search over the visible collections and, for a local search, the enrolled Mac sources as
 * collections of their own (never the MCP bridge or a remote project).
 */
export async function runKnowledgeSearch(
  deps: KnowledgeSearchRunDeps,
  workspace: ResolvedKnowledgeWorkspace | null | readonly ResolvedKnowledgeWorkspace[],
  request: { query: string; collection?: string; limit?: number },
  includeMacSources: boolean,
): Promise<KnowledgeSearchResponse> {
  const { config, collections } = await deps.visible(workspace);
  // One local project searches with its own settings; No project and the MCP bridge use the defaults.
  const key = workspace && !Array.isArray(workspace) && !(workspace as ResolvedKnowledgeWorkspace).remote ? (workspace as ResolvedKnowledgeWorkspace).key : null;
  const mac = includeMacSources ? await deps.macSnapshot() : undefined;
  const response = await searchKnowledgeCollections({
    retrieval: await deps.retrieval(key),
    visible: [...collections, ...macSearchIdentities(mac)],
    query: request.query,
    ...(request.collection ? { collection: request.collection } : {}),
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
    loadEntries: async (id) => {
      const kind = macSourceKindOfCollection(id);
      return kind ? mac?.entries.get(kind) : deps.loadEntries(id);
    },
    embedder: await deps.embedder(config, key),
  });
  return finishMacSearch(response, mac);
}

/** Names and descriptions of the enrolled, indexed Mac sources for the agent's instructions. */
export async function macContributions(macSources: KnowledgeMacSources): Promise<Array<{ name: string; description: string }>> {
  const mac = await macSources.searchSnapshot().catch(() => undefined);
  return (mac?.kinds ?? [])
    .filter((kind) => (mac?.entries.get(kind)?.length ?? 0) > 0)
    .map((kind) => ({ name: MAC_SOURCE_LABELS[kind].collection, description: MAC_SOURCE_LABELS[kind].description }));
}

/** The collections a search sees for the snapshot's sources. */
export function macSearchIdentities(mac: MacSearchSnapshot | undefined) {
  return (mac?.kinds ?? []).map((kind) => ({
    id: macSourceCollectionId(kind),
    name: MAC_SOURCE_LABELS[kind].collection,
    description: MAC_SOURCE_LABELS[kind].description,
  }));
}

function withConflicts(response: KnowledgeSearchResponse): KnowledgeSearchResponse {
  const conflicts = detectKnowledgeConflicts(response.results);
  return conflicts.length > 0 ? { ...response, conflicts } : response;
}

/**
 * The response after ranking: passages of a source revoked (or whose connector was turned off)
 * while the search ran are dropped, the searched sources are named, and conflicts are reported.
 */
export async function finishMacSearch(response: KnowledgeSearchResponse, mac: MacSearchSnapshot | undefined): Promise<KnowledgeSearchResponse> {
  if (!mac || mac.kinds.length === 0) return withConflicts(response);
  const still = await mac.stillSearchable();
  const keep = (id: string) => {
    const kind = macSourceKindOfCollection(id);
    return !kind || still.has(kind);
  };
  const searched = mac.kinds.filter((kind) => still.has(kind));
  return withConflicts({
    ...response,
    collections: response.collections.filter((collection) => keep(collection.id)),
    results: response.results.filter((result) => keep(result.collectionId)),
    ...(searched.length > 0 ? { macSources: searched } : {}),
  });
}

function macKind(value: unknown): KnowledgeMacSourceKind {
  if (typeof value === "string" && (KNOWLEDGE_MAC_SOURCE_KINDS as readonly string[]).includes(value)) return value as KnowledgeMacSourceKind;
  throw new KnowledgeRequestError("Choose Notes, Mail or Calendar.");
}

function refuseRemote(ref: KnowledgeWorkspaceRef | null | undefined): void {
  if (resolveKnowledgeWorkspace(ref)?.remote) throw new KnowledgeRequestError("Mac sources can be searched only from projects on this Mac.");
}

async function asRequestError(operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof KnowledgeRequestError) throw error;
    throw new KnowledgeRequestError(error instanceof Error ? error.message : String(error));
  }
}

type MacRequest = { workspace: KnowledgeWorkspaceRef | null; kind: KnowledgeMacSourceKind };

export function createMacSourceRequests(macSources: KnowledgeMacSources) {
  const change = (operation: (kind: KnowledgeMacSourceKind) => Promise<void>) => async (request: MacRequest): Promise<KnowledgeMacSourcesListing> => {
    refuseRemote(request?.workspace);
    const kind = macKind(request?.kind);
    await asRequestError(() => operation(kind));
    return macSources.list(false);
  };
  return {
    listMacSources: (request: { workspace: KnowledgeWorkspaceRef | null }) => macSources.list(resolveKnowledgeWorkspace(request?.workspace)?.remote === true),
    enrollMacSource: change((kind) => macSources.enroll(kind)),
    refreshMacSource: change((kind) => macSources.refresh(kind)),
    revokeMacSource: change((kind) => macSources.revoke(kind)),
  };
}
